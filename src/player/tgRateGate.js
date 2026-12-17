// src/player/tgRateGate.js
// Límite COMÚN de descargas a la vez con Telegram y pausa compartida cuando Telegram pide esperar.
//
// v0.9.89 — log del 17/12 (PC por cable, 300 Mbps): 4-6 MB/s y 294 «Telegram pide esperar 1-2 s» en
// 7 minutos (unas 7 por segundo, sin parar). Causa: cada almacén de trozos (readAhead.js) lanzaba hasta
// 8 descargas, más las de respaldo (tgSenderPool.js), más la precarga de la parte siguiente: 11-16
// peticiones a la vez. Telegram respondía FLOOD_WAIT, cada bloque esperaba POR SU CUENTA 1-2 s y al
// terminar la espera todos volvían a la vez… y Telegram volvía a frenarlos. Un círculo.
//
// Ahora todas las descargas (reproductor, partes, descargas a disco) pasan por aquí:
//  - empiezan con 4 a la vez (una por conexión del grupo de tgSenderPool.js);
//  - si Telegram pide esperar, se para TODO el tiempo que pide (una sola vez, no bloque a bloque) y se
//    vuelve a 4;
//  - solo si pasan 15 s sin ninguna espera y todos los huecos están ocupados se sube de uno en uno (cada 5 s) hasta
//    el máximo del modo de carga (normal 8, leve 4, suave 2);
//  - lo que pide el reproductor para seguir (urgent) pasa delante de la precarga.
// Vale igual para Web y APK (las dos descargan por GramJS desde la web).
import { getLoadProfile } from '../settings/loadMode.js';

const START_LIMIT = 4;            // descargas a la vez al empezar y tras cada espera de Telegram
const RAMP_QUIET_MS = 15000;      // tiempo sin esperas de Telegram antes de subir
const RAMP_EVERY_MS = 5000;       // como mucho una subida cada 5 s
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
      client, premiumChecked: false,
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
  if (t - g.calmSince < RAMP_QUIET_MS || t - g.lastRamp < RAMP_EVERY_MS) return;
  // Solo se sube si todos los huecos están ocupados o hay cola (readAhead.js no pide más que el límite)
  if (g.active < g.limit && g.urgentQ.length + g.normalQ.length === 0) return;
  g.limit++;
  g.lastRamp = t;
}

function pump(g) {
  const t = now();
  if (t < g.pauseUntil) { schedule(g, g.pauseUntil); return; }
  maybeRamp(g);
  while (g.active < g.limit) {
    const item = g.urgentQ.shift() || g.normalQ.shift();
    if (!item) break;
    if (item.isClosed?.()) { item.resolve(false); continue; }   // ya nadie lo quiere: no ocupa hueco
    g.active++;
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

/** Telegram ha pedido esperar `seconds`: se para todo ese tiempo y se vuelve a 4 a la vez. */
export function noteFlood(client, seconds, label = 'stream') {
  const g = gateOf(client);
  const t = now();
  g.floods++;
  g.lastFlood = t;
  g.calmSince = t;
  const wasPaused = t < g.pauseUntil;   // los bloques que ya estaban en vuelo también avisan: un solo aviso
  const until = t + seconds * 1000 + PAUSE_MARGIN_MS;
  if (until > g.pauseUntil) g.pauseUntil = until;
  const before = g.limit;
  g.limit = Math.min(START_LIMIT, maxLimit());
  if (!wasPaused) {
    g.floodPauses++;
    // Un aviso por pausa, no uno por bloque (antes 294 líneas en 7 minutos).
    console.warn(`[${label}] Telegram pide esperar ${seconds} s: se pausan todas las descargas`
      + `${before !== g.limit ? ` y se vuelve a ${g.limit} a la vez (antes ${before})` : ''}.`);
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
