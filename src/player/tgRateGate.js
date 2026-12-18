// src/player/tgRateGate.js
// Límite COMÚN de descargas a la vez con Telegram y pausa compartida cuando Telegram pide esperar.
//
// v0.9.89 — Corrección de cortes con buena conexión (web y APK).
// La versión 0.9.88 era demasiado agresiva con FLOOD_WAIT y en la práctica dejaba el vídeo sin datos:
//   · empezaba con 4 descargas a la vez aunque el modo de carga permitiera 8;
//   · una espera de 1 s (normal incluso con Premium) partía el límite a la mitad (4 → 2);
//   · además escalonaba cada petición nueva 150 ms (hasta 1 s) durante 30 s: con bloques de 512 KB eso
//     es un techo fijo de ~3,4 MB/s (o 0,5 MB/s), justo lo que se veía en el log («listo por delante 0 MB»).
// Ahora:
//   · se empieza con el límite del modo de carga (normal 8, leve 4, suave 2) o el manual de desarrollador;
//   · una espera corta (≤ 2 s) pausa todo lo que pida Telegram y solo resta 1, sin bajar de la mitad del máximo;
//   · solo una espera larga (> 2 s) parte el límite a la mitad;
//   · el escalonado entre peticiones es de 40 ms y solo los 2 s siguientes a la pausa (sin techo de velocidad);
//   · tras 10 s sin esperas se recupera 1 cada 2 s hasta el máximo;
//   · el reproductor (urgente) tiene siempre 1 hueco reservado por encima del límite: la precarga no lo bloquea.
// v0.9.91 — una espera corta ya NO para todas las descargas: solo el bloque afectado espera (con su turno
// ocupado). Solo una espera larga (> 2 s) pausa todo. El log muestra el código real de Telegram
// (FLOOD_WAIT_n o FLOOD_PREMIUM_WAIT_n) y se resume como mucho cada 10 s.
// v0.9.92 — la espera corta la cumple la CONEXIÓN que la recibió (tgSenderPool.js); el bloque sigue por otra.
// Web y APK usan este planificador; no se cambian las preferencias del dispositivo.
import { getLoadProfile } from '../settings/loadMode.js';

const SHORT_WAIT_S = 2;           // FLOOD_WAIT de hasta 2 s: aviso de ritmo, no castigo
const RECOVERY_QUIET_MS = 10000;  // tiempo sin esperas de Telegram antes de volver a subir
const RAMP_EVERY_MS = 2000;       // como mucho una subida cada 2 s
const PAUSE_MARGIN_MS = 250;      // margen tras la espera pedida por Telegram
const RESUME_SPACING_MS = 40;     // escalonado al reanudar tras una pausa (no limita la velocidad)
const RESUME_WINDOW_MS = 2000;    // solo durante este tiempo después de la pausa
const URGENT_EXTRA = 1;           // huecos extra solo para lo que espera el reproductor
const LOG_EVERY_MS = 10000;       // como mucho un aviso de espera en el log cada 10 s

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
  return Math.max(1, manualConcurrency() || Number(getLoadProfile().concurrency) || 4);
}

/** Lo mínimo a lo que baja una espera corta: la mitad del máximo (nunca más que el máximo). */
function softFloor(max) {
  return Math.min(max, Math.max(2, Math.ceil(max / 2)));
}

function gateOf(client) {
  const key = client && typeof client === 'object' ? client : gateOf;
  let g = gates.get(key);
  if (!g) {
    g = {
      limit: maxLimit(), active: 0, urgentQ: [], normalQ: [],
      pauseUntil: 0, lastFlood: 0, lastRamp: 0, floods: 0, floodPauses: 0, timer: null,
      client, premiumChecked: false, nextStart: 0, spaceUntil: 0, lastCut: 0, lastLog: 0, codes: {},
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
  if (t - g.lastFlood < RECOVERY_QUIET_MS || t - g.lastRamp < RAMP_EVERY_MS) return;
  g.limit++;
  g.lastRamp = t;
}

function canStartUrgent(g) { return g.urgentQ.length > 0 && g.active < g.limit + URGENT_EXTRA; }
function canStartNormal(g) { return g.normalQ.length > 0 && g.active < g.limit; }

function pump(g) {
  const t = now();
  if (t < g.pauseUntil) { schedule(g, g.pauseUntil); return; }
  maybeRamp(g);
  for (;;) {
    // Quitar de delante lo que ya nadie quiere (vídeo cerrado): no ocupa hueco
    while (g.urgentQ[0]?.isClosed?.()) g.urgentQ.shift().resolve(false);
    while (g.normalQ[0]?.isClosed?.()) g.normalQ.shift().resolve(false);
    const q = canStartUrgent(g) ? g.urgentQ : (canStartNormal(g) ? g.normalQ : null);
    if (!q) break;
    const ts = now();
    if (ts < g.spaceUntil && ts < g.nextStart) { schedule(g, g.nextStart); return; }
    const item = q.shift();
    g.active++;
    if (ts < g.spaceUntil) g.nextStart = ts + RESUME_SPACING_MS;
    item.resolve(true);
  }
  // Si quedó cola y el límite aún puede subir, volver a mirar cuando toque
  if (g.normalQ.length && g.limit < maxLimit()) {
    schedule(g, Math.max(g.lastFlood + RECOVERY_QUIET_MS, g.lastRamp + RAMP_EVERY_MS));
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

/**
 * Aviso de espera de Telegram. Devuelve true si se ha pausado TODO (espera larga) y false si la espera
 * es corta: entonces solo la cumple el bloque que la recibió (tgDownloadPool.js) y el resto sigue.
 */
export function noteFlood(client, seconds, label = 'stream', code = 'FLOOD_WAIT') {
  const g = gateOf(client);
  seconds = Number(seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return false;
  const t = now();
  g.floods++;
  g.codes[code] = (g.codes[code] || 0) + 1;
  const before = g.limit;
  const max = maxLimit();
  const short = seconds <= SHORT_WAIT_S;
  // Una reducción como mucho cada 2 s (los bloques en vuelo avisan todos a la vez)
  // Una espera larga recorta siempre, salvo que ya estemos en su pausa (los bloques en vuelo avisan todos)
  const cut = short ? t - g.lastCut >= RAMP_EVERY_MS : t >= g.pauseUntil;
  if (cut) {
    g.limit = short
      ? Math.max(Math.min(before, softFloor(max)), before - 1)
      : Math.max(1, Math.min(max, Math.floor(before / 2)));
    g.lastCut = t;
  }
  g.lastFlood = t;
  if (!short) {
    const until = t + seconds * 1000 + PAUSE_MARGIN_MS;
    if (until > g.pauseUntil) {
      g.pauseUntil = until;
      g.nextStart = until;
      g.spaceUntil = until + RESUME_WINDOW_MS;
      g.floodPauses++;
    }
    schedule(g, g.pauseUntil);
  }
  // Log resumido: el primer aviso y luego como mucho uno cada 10 s, con el código real de Telegram.
  if (!g.lastLog || t - g.lastLog >= LOG_EVERY_MS) {
    const codes = Object.entries(g.codes).map(([k, n]) => `${k}×${n}`).join(', ');
    console.warn(`[${label}] Telegram pide esperar ${seconds} s (${codes}${g.lastLog ? ` en ${Math.round((t - g.lastLog) / 1000)} s` : ''})`
      + (short ? ': esa conexión descansa y el bloque sigue por otra' : ': se pausan todas las descargas')
      + `${before !== g.limit ? `; ${g.limit} a la vez (antes ${before})` : ''}.`);
    g.lastLog = t;
    g.codes = {};
    checkPremium(g);
  }
  return !short;
}

/** true si Telegram ha pedido esperar hace menos de `ms` (para no lanzar peticiones de respaldo). */
export function recentFlood(client, ms = 20000) {
  const g = gates.get(client && typeof client === 'object' ? client : gateOf);
  return !!g && now() - g.lastFlood < ms;
}

/** Descargas a la vez permitidas ahora mismo (readAhead.js no lanza más que esto). */
export function currentLimit() {
  return lastGate ? lastGate.limit : maxLimit();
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
