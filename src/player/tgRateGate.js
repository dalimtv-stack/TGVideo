// src/player/tgRateGate.js
// Límite COMÚN de descargas a la vez con Telegram y pausa compartida cuando Telegram pide esperar.
//
// Cada petición usa un turno común. Tras FLOOD_WAIT se reduce el paralelismo y se escalonan
// los nuevos turnos: repetir la misma ráfaga tras cada pausa vuelve a provocar el mismo límite.
// Web y APK usan este planificador; no se cambian las preferencias del dispositivo.
import { getLoadProfile } from '../settings/loadMode.js';

const START_LIMIT = 4;            // descargas a la vez al empezar
const RAMP_QUIET_MS = 15000;      // tiempo sin esperas de Telegram antes de subir
const RAMP_EVERY_MS = 5000;       // como mucho una subida cada 5 s
const RECOVERY_QUIET_MS = 30000;  // recuperación conservadora tras una pausa
const PAUSE_MARGIN_MS = 250;      // margen tras la espera pedida por Telegram

const gates = new WeakMap();      // client -> estado
let lastGate = null;              // para el diagnóstico (normalmente hay un solo cliente)
let bypass = false;               // prueba de velocidad (__tgBench): mide sin límite

const now = () => Date.now();

function manualConcurrency() {
  try {
    const w = (typeof window !== 'undefined' && window.__tgTune) || {};
    if (w.concurrency != null && Number(w.concurrency) >= 1) return Math.floor(Number(w.concurrency));
    const t = JSON.parse(localStorage.getItem('tgvideo_tune') || '{}') || {};
    if (t.concurrency != null && Number(t.concurrency) >= 1) return Math.floor(Number(t.concurrency));
  } catch (_) { /* sin localStorage */ }
  return 0;
}

function maxLimit() {
  return Math.max(1, manualConcurrency() || Number(getLoadProfile().concurrency) || START_LIMIT);
}

function gateOf(client) {
  const key = client && typeof client === 'object' ? client : gateOf;
  let g = gates.get(key);
  if (!g) {
    g = {
      limit: Math.min(START_LIMIT, maxLimit()), active: 0, urgentQ: [], normalQ: [],
      pauseUntil: 0, lastFlood: 0, lastRamp: 0, calmSince: now(), floods: 0, floodPauses: 0, timer: null,
      client, premiumChecked: false, nextStart: 0, spacing: 0,
    };
    gates.set(key, g);
  }
  lastGate = g;
  return g;
}

function schedule(g, at) {
  if (g.timer) return;
  g.timer = setTimeout(() => { g.timer = null; pump(g); }, Math.max(0, at - now()));
}

function maybeRamp(g) {
  const t = now();
  const max = maxLimit();
  if (g.limit > max) g.limit = max;   // el modo de carga se ha bajado mientras tanto
  if (g.limit >= max) return;
  const quiet = g.lastFlood ? RECOVERY_QUIET_MS : RAMP_QUIET_MS;
  if (t - g.calmSince < quiet || t - g.lastRamp < RAMP_EVERY_MS) return;
  g.spacing = 0;
  // Solo se sube si todos los huecos están ocupados o hay cola (readAhead.js no pide más que el límite)
  if (g.active < g.limit && g.urgentQ.length + g.normalQ.length === 0) return;
  g.limit++;
  g.lastRamp = t;
}

function pump(g) {
  const t = now();
  if (t < g.pauseUntil) { schedule(g, g.pauseUntil); return; }
  maybeRamp(g);
  if (g.spacing && t - g.calmSince >= RECOVERY_QUIET_MS) g.spacing = 0;
  while (g.active < g.limit) {
    if (g.spacing && now() < g.nextStart) { schedule(g, g.nextStart); return; }
    const item = g.urgentQ.shift() || g.normalQ.shift();
    if (!item) break;
    if (item.isClosed?.()) { item.resolve(false); continue; }   // ya nadie lo quiere: no ocupa hueco
    g.active++;
    if (g.spacing) g.nextStart = now() + g.spacing;
    item.resolve(true);
  }
}

/**
 * Espera turno para una petición a Telegram. Devuelve true (hay que llamar a release después) o false
 * si mientras esperaba se cerró el vídeo (no hay que descargar ni liberar nada).
 */
export function acquire(client, { urgent = false, isClosed = null } = {}) {
  if (bypass) return Promise.resolve(true);
  const g = gateOf(client);
  return new Promise((resolve) => {
    (urgent ? g.urgentQ : g.normalQ).push({ resolve, isClosed });
    pump(g);
  });
}

export function release(client) {
  if (bypass) return;
  const g = gateOf(client);
  g.active = Math.max(0, g.active - 1);
  pump(g);
}

/** Pausa compartida y reducción adaptativa, una vez por episodio (no por cada bloque en vuelo). */
export function noteFlood(client, seconds, label = 'stream') {
  const g = gateOf(client);
  seconds = Number(seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  const t = now();
  g.floods++;
  g.lastFlood = t;
  g.calmSince = t;
  const wasPaused = t < g.pauseUntil;   // los bloques que ya estaban en vuelo también avisan: un solo aviso
  const until = t + seconds * 1000 + PAUSE_MARGIN_MS;
  if (until > g.pauseUntil) g.pauseUntil = until;
  const before = g.limit;
  if (!wasPaused) {
    g.limit = Math.max(1, Math.min(maxLimit(), Math.floor(before / 2)));
    g.spacing = Math.min(1000, Math.max(150, g.spacing * 2));
    g.nextStart = g.pauseUntil;
    g.floodPauses++;
    // Un aviso por pausa, no uno por bloque (antes 294 líneas en 7 minutos).
    console.warn(`[${label}] Telegram pide esperar ${seconds} s: se pausan todas las descargas`
      + `${before !== g.limit ? ` y se reduce a ${g.limit} a la vez (antes ${before})` : ''}.`);
    checkPremium(g);
  }
  schedule(g, g.pauseUntil);
}

/** true si Telegram ha pedido esperar hace menos de `ms` (para no lanzar peticiones de respaldo). */
export function recentFlood(client, ms = 20000) {
  const g = gates.get(client && typeof client === 'object' ? client : gateOf);
  return !!g && now() - g.lastFlood < ms;
}

/** Descargas a la vez permitidas ahora mismo (readAhead.js no lanza más que esto). */
export function currentLimit() {
  return lastGate ? lastGate.limit : Math.min(START_LIMIT, maxLimit());
}

/** Para la prueba de velocidad (__tgBench): mide la concurrencia pedida sin este límite. */
export function setGateBypass(on) { bypass = !!on; }

export function getGateStats() {
  const g = lastGate;
  if (!g) return { limit: currentLimit(), active: 0, queued: 0, floods: 0, floodPauses: 0, paused: false };
  return {
    limit: g.limit, active: g.active, queued: g.urgentQ.length + g.normalQ.length,
    floods: g.floods, floodPauses: g.floodPauses, paused: now() < g.pauseUntil,
  };
}

/**
 * Telegram frena las descargas de las cuentas sin Premium con esperas cortas de 1-2 s (FLOOD_PREMIUM_WAIT),
 * y GramJS las convierte en el mismo error que un FLOOD_WAIT normal. Se apunta una vez en el log si la
 * cuenta tiene Premium o no, para saber si el límite lo pone Telegram a la cuenta.
 */
function checkPremium(g) {
  if (g.premiumChecked || !g.client?.getMe) return;
  g.premiumChecked = true;
  Promise.resolve().then(() => g.client.getMe()).then((me) => {
    console.info(`[tgRateGate] Cuenta de Telegram ${me?.premium ? 'CON' : 'SIN'} Premium`
      + (me?.premium ? '.' : ': Telegram puede limitar la velocidad de descarga de esta cuenta.'));
  }).catch(() => {});
}
