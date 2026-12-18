// src/player/readAhead.js
// Almacén de trozos con lectura anticipada CONTINUA (ventana deslizante) para el streaming desde Telegram.
//
// Qué cambia respecto a la versión anterior:
//  - La descarga la dirige el propio almacén: cada vez que termina un trozo (o el reproductor lee uno)
//    se rellenan los huecos de la ventana hasta `concurrency` descargas en vuelo. Antes la cola se
//    reconstruía solo en prefetch() y se descartaba entera en cada llamada.
//  - Los trozos que pide el reproductor cuentan dentro del límite de descargas simultáneas.
//  - Varios "cursores" (posiciones de lectura): ExoPlayer puede leer a la vez el índice del MKV (final
//    del archivo) y la reproducción, o seguir drenando una conexión vieja tras un salto. El cursor más
//    reciente manda y tiene la ventana completa; los demás solo una ventana corta y caducan.
//  - Expulsión de caché por distancia al cursor, no "lo de detrás, luego lo más lejano".
//  - Diagnóstico: MB/s, mín/máx por segundo, latencia por trozo, lag del hilo JS (indicador de CPU),
//    MB listos por delante y cuántas veces el reproductor tuvo que esperar un trozo.
//  - Ajustes sin recompilar: window.__tgTune = { concurrency, aheadChunks, maxCached, keepBehind, lanes }
//    o localStorage 'tgvideo_tune' (JSON).
//
// Misma API que antes (CHUNK, createChunkStore, sliceChunks): stream.js y multiPartStream.js no cambian.
// fetchChunk recibe ahora (idx, lane); lane es 0 mientras `lanes` = 1 y permite repartir luego los
// trozos entre varias conexiones sin tocar este archivo.
//
// v0.9.90 — trozos de 1 MB: la mitad de peticiones a Telegram para la misma velocidad (menos FLOOD_WAIT).
// v0.9.89 — fetchChunk recibe un tercer argumento `urgent` (true = lo espera el reproductor ahora mismo).
// Las descargas pasan por tgRateGate.js, que empieza con 4 a la vez y para todo si Telegram pide esperar;
// la precarga de aquí no lanza más de lo que ese límite deja (antes 8 por almacén + otros almacenes).

import { TG_CHUNK } from './tgDownloadPool.js';
import { getLoadProfile } from '../settings/loadMode.js';
import { currentLimit, getGateStats, setGateBypass } from './tgRateGate.js';

export const CHUNK = TG_CHUNK;          // 1 MB desde v0.9.90 (antes 512 KB), ver tgDownloadPool.js
// Los ajustes de ventana/caché (DEFAULTS, modo de carga, tgvideo_tune, iOS, lean) siguen expresados en trozos
// de 512 KB como siempre; tune() los convierte al tamaño real del trozo para no cambiar la memoria usada.
const LEGACY_CHUNK = 512 * 1024;
const UNIT = LEGACY_CHUNK / CHUNK;      // 0,5 con trozos de 1 MB

const DEFAULTS = {
  // v0.9.69: 8 en vez de 12. Pruebas del 08/12 en Fire TV: 8 → 5,6-6,0 MB/s, 12 → 5,6-6,1 MB/s (sin mejora)
  // y con 12 Telegram empezaba a responder FLOOD_WAIT (17 esperas en el log), frenando la descarga.
  concurrency: 12,     // v0.9.92: techo; el modo de carga lo baja (normal 12 en 8 conexiones, tgSenderPool.js)
  aheadChunks: 80,     // ventana por delante del cursor principal: ~40 MB
  maxCached: 120,      // ~60 MB en memoria por archivo (parte)
  keepBehind: 4,       // trozos ya leídos que se conservan (pequeños retrocesos)
  lanes: 1,            // reparto de trozos entre conexiones (1 = una sola)
};
// v0.9.87: con ExoPlayer y «Archivo temporal» el colchón grande ya está en disco (DiskBuffer) y esta caché solo
// tiene que mantener ocupadas las descargas en vuelo: ventana de 16 trozos (8 MB) y como mucho 32 en memoria
// (16 MB), en vez de 20-40 MB (modo suave) o 40-60 MB (normal). exoplayer.js lo activa al abrir y lo quita al cerrar.
const LEAN_AHEAD_CHUNKS = 16;
const LEAN_EXTRA_CHUNKS = 16;
let leanCache = false;
export function setLeanCache(on) { leanCache = !!on; }

const BACKGROUND_CONCURRENCY = 2;       // almacén que aún no ha leído nadie (precarga de la parte siguiente)
const BACK_NEAR = 8;                    // un acceso a ≤8 trozos por detrás del cursor sigue siendo el mismo cursor
const SECONDARY_AHEAD = 8;              // lectura anticipada de los cursores que no son el más reciente
const SECONDARY_TTL_MS = 15000;
const MAX_CURSORS = 3;
const FAIL_BACKOFF_MS = 2000;           // un trozo fallado no se vuelve a precargar hasta pasado este tiempo
const TICK_MS = 100;
const REPORT_MS = 5000;

// v0.9.91: tamaño total del vídeo abierto (stream.js). Con la duración del <video> se calcula cuántos
// Mbps necesita de media y se compara en el log con lo que da Telegram.
let mediaSize = 0;
export function setMediaSize(bytes) { mediaSize = Number(bytes) || 0; }
function videoNeedMbps() {
  try {
    const v = typeof document !== 'undefined' && document.querySelector('video');
    const d = Number(v?.duration);
    if (!mediaSize || !Number.isFinite(d) || d <= 0) return 0;
    return +((mediaSize * 8) / d / 1e6).toFixed(1);
  } catch (_) { return 0; }
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// iPhone / iPad (Safari web): iOS cierra la pestaña sin avisar (pantalla en blanco) si la página usa
// demasiada memoria, y Safari ya guarda su propio búfer del vídeo. Allí la reserva es la mitad:
// ~20 MB por delante y ~28 MB en memoria como máximo por archivo.
const IOS_DEFAULTS = { aheadChunks: 40, maxCached: 56 };
function isIOSWeb() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function hasManualTune(key) {
  try { return (JSON.parse(localStorage.getItem('tgvideo_tune') || '{}') || {})[key] != null; } catch (_) { return false; }
}

function tune() {
  let t = isIOSWeb() ? { ...IOS_DEFAULTS } : {};
  try { t = { ...t, ...(JSON.parse(localStorage.getItem('tgvideo_tune') || '{}') || {}) }; } catch (_) { /* sin localStorage */ }
  if (typeof window !== 'undefined' && window.__tgTune) t = { ...t, ...window.__tgTune };
  const out = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    const v = Number(t[k]);
    if (Number.isFinite(v) && v >= 1) out[k] = Math.floor(v);
  }
  // Modo de carga del dispositivo (Ajustes > Reproducción): limita las descargas a la vez.
  // Un ajuste manual de desarrollador (tgvideo_tune / __tgTune, p. ej. la prueba de velocidad) manda.
  const manual = (typeof window !== 'undefined' && window.__tgTune?.concurrency != null) || hasManualTune('concurrency');
  if (!manual) out.concurrency = Math.max(1, Math.min(out.concurrency, getLoadProfile().concurrency));
  // v0.9.80: también la memoria por delante (modo suave ≈ 20 MB en vez de 40), salvo ajuste manual.
  const manualAhead = (typeof window !== 'undefined' && window.__tgTune?.aheadChunks != null) || hasManualTune('aheadChunks');
  const profAhead = Number(getLoadProfile().aheadChunks);
  if (!manualAhead && Number.isFinite(profAhead) && profAhead >= 8) out.aheadChunks = Math.min(out.aheadChunks, Math.floor(profAhead));
  if (!hasManualTune('maxCached') && !(typeof window !== 'undefined' && window.__tgTune?.maxCached != null)) {
    out.maxCached = Math.min(out.maxCached, out.aheadChunks + 40);   // normal: 120 (≈60 MB) como siempre
  }
  if (leanCache) {
    // Ajustes manuales de desarrollador (tgvideo_tune / __tgTune) siguen mandando
    if (!manualAhead) out.aheadChunks = Math.min(out.aheadChunks, LEAN_AHEAD_CHUNKS);
    if (!hasManualTune('maxCached') && !(typeof window !== 'undefined' && window.__tgTune?.maxCached != null)) {
      out.maxCached = Math.min(out.maxCached, out.aheadChunks + LEAN_EXTRA_CHUNKS);
    }
  }
  out.maxCached = Math.max(out.maxCached, out.aheadChunks + 16);
  // v0.9.90: de trozos de 512 KB a trozos reales (1 MB) — mismos MB por delante y en memoria.
  // La ventana nunca es menor que las descargas a la vez (si no, sobrarían huecos sin usar).
  out.aheadChunks = Math.max(out.concurrency, Math.ceil(out.aheadChunks * UNIT));
  out.maxCached = Math.max(out.aheadChunks + 8, Math.ceil(out.maxCached * UNIT));
  out.keepBehind = Math.max(2, Math.ceil(out.keepBehind * UNIT));
  return out;
}

// ---------- Diagnóstico ----------
// window.__tgStreamStats se actualiza cada 5 s: { mbps (Mbps), mBps (MB/s), minMBps, maxMBps, latencyMs,
// lagMs, lagMaxMs, inflight, aheadMB, cached, starved, starvedMs, errors, bytesTotal }
const stats = {
  mbps: 0, mBps: 0, minMBps: 0, maxMBps: 0, latencyMs: 0, lagMs: 0, lagMaxMs: 0,
  inflight: 0, aheadMB: 0, cached: 0, starved: 0, starvedMs: 0, errors: 0, bytesTotal: 0,
};
if (typeof window !== 'undefined') window.__tgStreamStats = stats;
export const getStreamStats = () => stats;

const win = { bytes: 0, n: 0, latSum: 0, since: now(), sec: [], starved: 0, starvedMs: 0 };
let lagSum = 0, lagN = 0, lagMax = 0, lastTick = 0, ticker = null, tickCount = 0;
const stores = new Set();
let benchActive = false;      // durante la prueba de velocidad no se precarga (la medida sería falsa)

function recordChunk(bytes, ms) {
  stats.bytesTotal += bytes;
  win.bytes += bytes; win.n++; win.latSum += ms;
  const s = Math.floor((now() - win.since) / 1000);
  if (s >= 0) win.sec[s] = (win.sec[s] || 0) + bytes;
}

function report(t) {
  const dt = Math.max(0.001, (t - win.since) / 1000);
  let lo = Infinity, hi = 0;
  for (let s = 0, full = Math.floor(dt); s < full; s++) {
    const v = win.sec[s] || 0;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo)) lo = 0;
  let top = null;
  for (const s of stores) if (!top || s.info().touch > top.info().touch) top = s;
  const info = top ? top.info() : null;
  stats.mBps = +(win.bytes / dt / 1e6).toFixed(2);
  stats.mbps = +((win.bytes * 8) / dt / 1e6).toFixed(1);
  stats.minMBps = +(lo / 1e6).toFixed(2);
  stats.maxMBps = +(hi / 1e6).toFixed(2);
  stats.latencyMs = win.n ? Math.round(win.latSum / win.n) : 0;
  stats.lagMs = lagN ? Math.round(lagSum / lagN) : 0;
  stats.lagMaxMs = Math.round(lagMax);
  stats.inflight = info?.inflight ?? 0;
  stats.cached = info?.cached ?? 0;
  stats.aheadMB = info ? +((info.aheadChunks * CHUNK) / 1e6).toFixed(1) : 0;
  stats.starved = win.starved;
  stats.starvedMs = Math.round(win.starvedMs);
  stats.needMbps = videoNeedMbps();
  const gate = getGateStats();
  stats.gateLimit = gate.limit;
  stats.tgWaits = gate.floods - (win.floodsAt ?? gate.floods);
  win.floodsAt = gate.floods;
  if (win.bytes > 0 || win.starved > 0) {
    console.info(`[stream] ${stats.mBps} MB/s (${stats.mbps} Mbps; por segundo ${stats.minMBps}-${stats.maxMBps}) · `
      + `latencia ${stats.latencyMs} ms · en vuelo ${stats.inflight} · listo por delante ${stats.aheadMB} MB · `
      + `lag JS ${stats.lagMs}/${stats.lagMaxMs} ms · esperas del reproductor ${stats.starved} (${stats.starvedMs} ms) · `
      + `a la vez ${stats.gateLimit} · Telegram pidió esperar ${stats.tgWaits}`
      + (stats.needMbps ? ` · el vídeo necesita de media ${stats.needMbps} Mbps` : ''));
  }
  win.bytes = 0; win.n = 0; win.latSum = 0; win.since = t; win.sec = []; win.starved = 0; win.starvedMs = 0;
  lagSum = 0; lagN = 0; lagMax = 0;
}

// Un único temporizador compartido: mide el lag del hilo JS (si el cifrado MTProto lo satura, se nota
// aquí), informa cada 5 s y reactiva cada segundo las colas por si algún aviso se hubiera perdido.
function startTicker() {
  if (ticker || typeof setInterval === 'undefined') return;
  lastTick = now(); win.since = lastTick; tickCount = 0;
  ticker = setInterval(() => {
    const t = now();
    const lag = Math.max(0, t - lastTick - TICK_MS);
    lastTick = t;
    lagSum += lag; lagN++; if (lag > lagMax) lagMax = lag;
    if (++tickCount % 10 === 0) for (const s of stores) s.pump();
    if (t - win.since >= REPORT_MS) report(t);
  }, TICK_MS);
}
function stopTicker() {
  if (ticker && stores.size === 0) { clearInterval(ticker); ticker = null; }
}

/**
 * @param {(idx:number, lane:number)=>Promise<Uint8Array>} fetchChunk descarga el trozo idx (con reintentos)
 * @param {number} totalSize tamaño del archivo en bytes
 */
export function createChunkStore(fetchChunk, totalSize) {
  const T = tune();
  const numChunks = Math.max(1, Math.ceil((Number(totalSize) || 0) / CHUNK));
  const cache = new Map();      // idx -> Promise<Uint8Array>
  const ready = new Set();      // idx ya descargados
  const sizes = new Map();      // idx -> bytes de los trozos listos (v0.9.93: memoria retenida en el log)
  const badUntil = new Map();   // idx -> instante hasta el que no se precarga (tras un fallo)
  const cursors = [];           // { pos, count, t }: posiciones de lectura
  let inflight = 0;
  let closed = false;
  let demanded = false;         // false hasta que alguien lee: precarga en segundo plano
  let touch = 0;

  // ---- cursores ----
  const near = (c, idx) => idx >= c.pos - BACK_NEAR && idx <= c.pos + T.aheadChunks + 8;

  function ordered() { // más reciente primero; caducan los antiguos salvo el principal
    cursors.sort((a, b) => b.t - a.t);
    const t = Date.now();
    for (let i = cursors.length - 1; i > 0; i--) if (t - cursors[i].t > SECONDARY_TTL_MS) cursors.splice(i, 1);
    return cursors;
  }

  function cursorFor(idx) {
    let best = null;
    for (const c of cursors) {
      if (near(c, idx) && (!best || Math.abs(idx - c.pos) < Math.abs(idx - best.pos))) best = c;
    }
    return best;
  }

  function addCursor(idx, count) {
    ordered();
    while (cursors.length >= MAX_CURSORS) cursors.pop();
    const c = { pos: idx, count, t: Date.now() };
    cursors.push(c);
    return c;
  }

  // ---- expulsión de caché por distancia al cursor más cercano ----
  function evict() {
    if (cache.size <= T.maxCached) return;
    const list = ordered();
    const scoreOf = (i) => {
      let best = Infinity;
      for (const c of list) {
        const d = i >= c.pos ? i - c.pos : (c.pos - i <= T.keepBehind ? c.pos - i : 10000 + (c.pos - i));
        if (d < best) best = d;
      }
      return best;
    };
    const keys = [...cache.keys()].map(k => [k, scoreOf(k)]).sort((a, b) => b[1] - a[1]);
    for (const [k] of keys) {
      if (cache.size <= T.maxCached) break;
      // No expulsar promesas en vuelo: get() volvería a descargar el mismo bloque.
      if (!ready.has(k)) continue;
      cache.delete(k); ready.delete(k); sizes.delete(k);
    }
  }

  // ---- descarga ----
  function start(idx, urgent = false) {
    inflight++;
    const t0 = now();
    const p = Promise.resolve().then(() => fetchChunk(idx, idx % T.lanes, urgent));
    cache.set(idx, p);
    p.then((d) => {
      if (closed) return;
      const n = d?.length || 0;
      if (n === 0 && idx < numChunks - 1) { // vacío: se trata como fallo para poder reintentarlo
        if (cache.get(idx) === p) cache.delete(idx);
        badUntil.set(idx, Date.now() + FAIL_BACKOFF_MS);
        return;
      }
      if (cache.get(idx) === p) { ready.add(idx); sizes.set(idx, n); }
      recordChunk(n, now() - t0);
    }, () => {
      if (closed) return;
      if (cache.get(idx) === p) cache.delete(idx);
      badUntil.set(idx, Date.now() + FAIL_BACKOFF_MS);
      stats.errors++;
    }).finally(() => {
      inflight--;
      if (!closed) { evict(); pump(); }
    });
    return p;
  }

  // Siguiente trozo a descargar: primero la ventana del cursor más reciente, luego las de los demás
  function nextToFetch() {
    const list = ordered();
    const t = Date.now();
    for (let k = 0; k < list.length; k++) {
      const c = list[k];
      const len = k === 0 ? c.count : Math.min(c.count, SECONDARY_AHEAD);
      const last = Math.min(numChunks - 1, c.pos + len);
      for (let i = c.pos; i <= last; i++) {
        if (cache.has(i)) continue;
        if ((badUntil.get(i) || 0) > t) continue;
        return i;
      }
    }
    return -1;
  }

  function pump() {
    if (closed || benchActive) return;
    // Límite común de tgRateGate.js (4 al empezar, menos si Telegram pide esperar): no tiene sentido
    // poner más en cola, solo retrasaría lo que pide el reproductor.
    const cap = Math.max(1, Math.min(T.concurrency, currentLimit()));
    const limit = demanded ? cap : Math.min(BACKGROUND_CONCURRENCY, cap);
    while (inflight < limit) {
      const idx = nextToFetch();
      if (idx < 0) break;
      start(idx);
    }
  }

  const api = {
    numChunks,
    /** Trozo pedido por el reproductor: se descarga ya (cuenta en el límite) y mueve la ventana. */
    get(idx) {
      if (closed) return Promise.resolve(new Uint8Array(0));
      demanded = true;
      touch = Date.now();
      let c = cursorFor(idx);
      if (!c) c = addCursor(idx, T.aheadChunks);
      c.pos = idx; c.count = T.aheadChunks; c.t = touch;
      const wasReady = ready.has(idx);
      const p = cache.get(idx) || start(idx, true);
      if (!wasReady) {
        const t0 = now();
        p.then(() => {
          const w = now() - t0;
          if (w >= 20) { win.starved++; win.starvedMs += w; }
        }, () => {});
      }
      evict();
      pump(); // la ventana avanza con el reproductor sin esperar a un prefetch() externo
      return p;
    },
    /** Pide una ventana desde fromIdx. Si ya hay un cursor cerca solo reactiva la cola. */
    prefetch(fromIdx, count) {
      if (closed) return;
      const idx = Math.max(0, Math.min(numChunks - 1, Math.floor(Number(fromIdx)) || 0));
      if (!cursorFor(idx)) addCursor(idx, Math.max(1, Math.floor(Number(count)) || T.aheadChunks));
      pump();
    },
    /** Lectura puntual (capítulos, índices): usa la caché si ya está, sin mover la ventana de precarga. */
    peek(idx) {
      if (closed) return Promise.resolve(new Uint8Array(0));
      // Compartir también la lectura puntual: capítulos/índices no descargan otra copia.
      return cache.get(idx) || start(idx, false);
    },
    pump,
    /** Cuántos trozos quedan por precargar (para encadenar con la siguiente parte). */
    remainingAfter(idx) { return numChunks - 1 - idx; },
    info() {
      const c = ordered()[0];
      let ahead = 0;
      if (c) for (let i = c.pos + 1; i < numChunks && ready.has(i); i++) ahead++;
      return { touch, inflight, cached: cache.size, aheadChunks: ahead };
    },
    clear() {
      closed = true;
      cache.clear(); ready.clear(); sizes.clear(); badUntil.clear(); cursors.length = 0;
      stores.delete(api);
      stopTicker();
    },
    isClosed() { return closed; },
    /** Bytes de trozos ya descargados que este almacén retiene ahora mismo. */
    heldBytes() { let n = 0; for (const v of sizes.values()) n += v; return n; },
    /** Para la prueba de velocidad: descarga directa con el mismo camino que la reproducción. */
    fetchChunk,
    totalSize: Number(totalSize) || 0,
    wasDemanded() { return demanded; },
  };

  stores.add(api);
  startTicker();
  return api;
}

/**
 * v0.9.93: memoria que retienen TODOS los almacenes abiertos (trozos ya descargados), para el informe
 * de salud. Si sube sin parar mientras esto se mantiene estable, lo retenido no son los trozos.
 */
export function getHeldChunkStats() {
  let bytes = 0;
  for (const st of stores) bytes += st.heldBytes?.() || 0;
  return { stores: stores.size, bytes };
}

/**
 * v0.9.93: como sliceChunks, pero si el rango cabe en UN trozo devuelve una vista (subarray) sin copiar.
 * Para ExoPlayer: el bloque de 512 KB solo se lee para enviarlo por fetch (que ya hace su propia copia),
 * así cada bloque deja de crear otro Uint8Array de 512 KB. NO usar si el resultado se transfiere
 * (postMessage con [data.buffer]): eso vaciaría el trozo de la caché.
 */
export function sliceChunksView(chunks, firstIdx, start, end) {
  if (chunks.length === 1) {
    const c = chunks[0];
    const base = firstIdx * CHUNK;
    const from = start - base;
    const to = end - base + 1;
    if (c && from >= 0 && to <= c.length && to > from) return c.subarray(from, to);
  }
  return sliceChunks(chunks, firstIdx, start, end);
}

/** Copia a un único Uint8Array el rango [start, end] a partir de los trozos descargados. */
export function sliceChunks(chunks, firstIdx, start, end) {
  const out = new Uint8Array(end - start + 1);
  let written = 0;
  chunks.forEach((c, i) => {
    const base = (firstIdx + i) * CHUNK;
    const from = Math.max(0, start - base);
    const to = Math.min(c.length, end - base + 1);
    if (to > from) {
      const dest = base + from - start;
      if (dest !== written) throw new Error('Rango de vídeo incompleto: faltan bytes entre bloques');
      out.set(c.subarray(from, to), dest);
      written += to - from;
    }
  });
  if (written !== out.length) throw new Error(`Rango de vídeo incompleto: ${written}/${out.length} bytes`);
  return out;
}

// ---------- Banco de pruebas: window.__tgBench() ----------
// Con un vídeo abierto y EN PAUSA (no reproduciendo), mide la descarga pura con distinta concurrencia por
// la misma conexión. Lectura:
//  - MB/s sube con la concurrencia → el límite era la latencia: sirve la ventana deslizante.
//  - MB/s plano y lag JS alto → cuello de botella de CPU (cifrado en JS): Workers o descarga nativa.
//  - MB/s plano y lag JS bajo → límite por conexión/servidor: varias conexiones.
if (typeof window !== 'undefined') {
  window.__tgBench = async (levels = [1, 2, 4, 8, 12], seconds = 8) => {
    // Antes se usaba el ÚLTIMO almacén creado. Con vídeos por partes ese era la precarga de la parte
    // siguiente, que se libera a los 20 s: su descarga devolvía 0 bytes al instante y el bucle giraba
    // sin pausa 40 s seguidos (todo a 0 y la app congelada, log del 07/12). Ahora se usa el almacén
    // abierto que el reproductor ha leído más recientemente.
    let target = null;
    for (const s of stores) {
      if (s.isClosed() || !s.wasDemanded()) continue;
      if (!target || s.info().touch > target.info().touch) target = s;
    }
    if (!target) { console.warn('[bench] abre un vídeo y ponlo en pausa antes de medir.'); return null; }
    const fetcher = target.fetchChunk;
    const total = Math.max(1, Math.ceil(target.totalSize / CHUNK));
    const rows = [];
    // Antes se medía con la precarga del vídeo en marcha (12 bloques en vuelo): la prueba competía con
    // la reproducción y daba 0,01 MB/s. Ahora se detiene la precarga y se espera a que se vacíe.
    // El reproductor sigue pidiendo trozos aunque la precarga esté parada (log del 08/12: la prueba se hizo
    // con el vídeo en marcha y midió la mitad). Se espera hasta 30 s a que el reproductor deje de leer
    // (vídeo en pausa y su búfer ya servido); si no, se cancela en vez de dar datos falsos.
    const idleSince = () => Date.now() - (target.info().touch || 0);
    const pauseUntil = now() + 30000;
    if (idleSince() < 3000) console.warn('[bench] Pausa el vídeo: la prueba empieza cuando el reproductor deje de leer.');
    while (now() < pauseUntil && idleSince() < 3000) await new Promise(r => setTimeout(r, 250));
    if (idleSince() < 3000) {
      console.warn('[bench] Prueba cancelada: el vídeo seguía reproduciéndose y los datos no serían fiables.');
      throw new Error('el vídeo seguía reproduciéndose; ponlo en pausa y repite la prueba');
    }
    benchActive = true;
    setGateBypass(true);   // la prueba mide la concurrencia pedida, sin el límite común
    const waitUntil = now() + 20000;
    while (now() < waitUntil && [...stores].some(s => s.info().inflight > 0)) {
      await new Promise(r => setTimeout(r, 250));
    }
    let contaminated = false;
    try {
    let base = Math.floor(total * 0.6);
    for (const c of levels) {
      let next = base, bytes = 0, n = 0, errs = 0, latSum = 0, lagS = 0, lagC = 0, lagM = 0;
      let last = now();
      const lt = setInterval(() => {
        const t = now(); const lag = Math.max(0, t - last - 50); last = t;
        lagS += lag; lagC++; if (lag > lagM) lagM = lag;
      }, 50);
      const t0 = now();
      const endAt = t0 + seconds * 1000;
      await Promise.all(Array.from({ length: c }, async () => {
        while (now() < endAt) {
          const i = (next++) % total;
          const s = now();
          if (target.isClosed()) return;
          try {
            const d = await fetcher(i, 0);
            if (!d?.length) { errs++; await new Promise(r => setTimeout(r, 100)); continue; }
            bytes += d.length; n++; latSum += now() - s;
            if (Date.now() - (target.info().touch || 0) < 1000) contaminated = true;
          } catch (_) { errs++; await new Promise(r => setTimeout(r, 100)); }
        }
      }));
      clearInterval(lt);
      const dt = (now() - t0) / 1000;
      rows.push({
        concurrencia: c,
        'MB/s': +(bytes / dt / 1e6).toFixed(2),
        Mbps: +((bytes * 8) / dt / 1e6).toFixed(1),
        'latencia ms': n ? Math.round(latSum / n) : 0,
        'lag JS ms (medio/máx)': `${Math.round(lagS / Math.max(1, lagC))}/${Math.round(lagM)}`,
        errores: errs,
        ...(contaminated ? { aviso: 'el vídeo se reanudó durante la medida' } : {}),
      });
      contaminated = false;
      base = (next + 600) % total; // zona distinta para cada nivel, sin repetir lo ya descargado
    }
    } finally {
      benchActive = false;
      setGateBypass(false);
      for (const s of stores) s.pump();
    }
    console.table(rows);
    window.__tgBenchResult = rows;
    return rows;
  };
}
