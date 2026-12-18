// src/player/tgDownloadPool.js
// Descarga un bloque de 512 KiB de Telegram con la ruta estable de GramJS (iterDownload).
//
// Importante: todas las descargas de un vídeo comparten UNA conexión con el centro de datos de
// Telegram. Antes, cuando un solo bloque fallaba o tardaba, se reiniciaba esa conexión
// (resetExportedSenders): eso cortaba TODAS las descargas en curso, que a su vez fallaban y volvían
// a reiniciarla. Esa cadena de reinicios era la que dejaba el vídeo parado con «Telegram va lento».
// Ahora un fallo aislado solo reintenta su bloque, y la conexión se rehace únicamente si fallan
// varios bloques seguidos, como mucho una vez cada 20 s.
//
// Además, los bloques se reparten entre varias conexiones paralelas al mismo DC (tgSenderPool.js).
// Si ese grupo no se puede montar, se usa la ruta de GramJS de siempre.
//
// v0.9.80 — log del 16/12 (MiTV, modo suave): dos bloques (1634 y 1635) agotaron el plazo y la descarga
// estuvo ~2,5 min sin traer nada. Con el modo suave solo hay 2 descargas a la vez, así que los dos
// huecos ocupaban todas y nunca se llegaba a los 4 fallos seguidos que rehacen la conexión. Además,
// cada reintento esperaba antes a reconectar el cliente PRINCIPAL de GramJS (hasta 20 s), que no hace
// falta para las conexiones extra. Ahora:
//  - la conexión se rehace también si llevamos 15 s sin ningún bloque bueno y hay 2 fallos seguidos;
//  - solo se espera a reconectar el cliente principal en el último intento (ruta clásica de GramJS),
//    y como mucho 8 s.
//
// Las pausas de Telegram se registran ANTES de liberar el turno: release() reactiva la cola.
// v0.9.91: una espera corta la cumple solo el bloque afectado (las demás descargas siguen).
// v0.9.92: si el aviso llegó por una de las conexiones paralelas, esa conexión queda en reposo
// (tgSenderPool.js) y el bloque se repite AL MOMENTO por otra: ya no pierde 1-2 s con el turno ocupado.
// Un bloque incompleto no puede contarse como descarga correcta ni convertirse en un hueco de bytes.
import bigInt from 'big-integer';
import { ensureConnected, resetExportedSenders } from '../core/telegram.js';
import { fileInfoOf, downloadChunkPooled, resetSenderPools, floodWaitSeconds } from './tgSenderPool.js';
import { acquire, release, noteFlood } from './tgRateGate.js';

// v0.9.90: 1 MB por petición (máximo que admite upload.getFile; offset alineado a 1 MB, así que nunca cruza
// el límite de 1 MB). Con 512 KB Telegram contestaba FLOOD_WAIT cada ~2 s por número de peticiones:
// misma velocidad con la mitad de peticiones = menos pausas.
export const TG_CHUNK = 1024 * 1024;
const GRAMJS_PART = 512 * 1024;       // iterDownload de GramJS no pide más de 512 KB por petición
const REQUEST_TIMEOUT_MS = 30000;     // plazo MÁXIMO; con conexiones paralelas el real se adapta (8-30 s)
const RETRIES = 4;
const FAILS_BEFORE_RESET = 4;         // fallos seguidos (de cualquier bloque) antes de rehacer la conexión
const MIN_RESET_INTERVAL_MS = 20000;
const STALL_RESET_MS = 15000;         // sin ningún bloque bueno en este tiempo…
const STALL_RESET_FAILS = 2;          // …bastan 2 fallos seguidos para rehacer la conexión
const MAIN_RECONNECT_WAIT_MS = 8000;  // espera máxima a que el cliente principal reconecte
const MAX_FLOOD_WAITS = 12;           // esperas FLOOD_WAIT por bloque que no consumen intentos (v0.9.92: antes 8)
const MAX_FLOOD_WAIT_S = 30;          // una espera mayor ya no se aguanta durante la reproducción

const health = new WeakMap(); // client -> { fails, lastReset, resetting }

function healthOf(client) {
  let h = health.get(client);
  if (!h) { h = { fails: 0, lastReset: 0, resetting: null, lastOk: Date.now() }; health.set(client, h); }
  return h;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const infoCache = new WeakMap(); // media -> fileInfo

async function downloadChunk(client, media, idx, fileSize, isClosed, preferGramJs) {
  if (!preferGramJs) {
    const cacheable = media && typeof media === 'object';
    let info = cacheable ? infoCache.get(media) : undefined;
    if (info === undefined) { info = fileInfoOf(media); if (cacheable) infoCache.set(media, info); }
    if (info) {
      const data = await downloadChunkPooled(client, info, idx * TG_CHUNK, TG_CHUNK, REQUEST_TIMEOUT_MS);
      if (data) return isClosed() ? new Uint8Array(0) : data;
    }
  }
  return downloadWithGramJs(client, media, idx, fileSize, isClosed);
}

async function downloadWithGramJs(client, media, idx, fileSize, isClosed) {
  // Ruta clásica de GramJS (último intento): pide el bloque de 1 MB en dos peticiones de 512 KB.
  const start = idx * TG_CHUNK;
  const expected = Number(fileSize) > 0 ? Math.min(TG_CHUNK, Math.max(0, Number(fileSize) - start)) : TG_CHUNK;
  const options = {
    file: media, offset: bigInt(start), requestSize: GRAMJS_PART, chunkSize: GRAMJS_PART,
    limit: Math.max(1, Math.ceil(expected / GRAMJS_PART)),
  };
  if (Number(fileSize) > 0) options.fileSize = bigInt(Number(fileSize));
  const download = (async () => {
    const parts = [];
    let got = 0;
    for await (const chunk of client.iterDownload(options)) {
      if (isClosed()) return new Uint8Array(0);
      if (!chunk?.length) break;
      parts.push(new Uint8Array(chunk));
      got += chunk.length;
      if (got >= expected) break;
    }
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(got);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }
    return out;
  })();
  return withTimeout(download, REQUEST_TIMEOUT_MS, `bloque ${idx} de Telegram`);
}

/** Rehace la conexión de descarga solo si hay muchos fallos seguidos y no se ha hecho hace poco. */
async function maybeResetConnection(client, label) {
  const h = healthOf(client);
  if (h.resetting) return h.resetting;
  const t = Date.now();
  const stalled = h.fails >= STALL_RESET_FAILS && t - (h.lastOk || 0) >= STALL_RESET_MS;
  if ((h.fails < FAILS_BEFORE_RESET && !stalled) || t - h.lastReset < MIN_RESET_INTERVAL_MS) return;
  console.warn(stalled && h.fails < FAILS_BEFORE_RESET
    ? `[${label}] ${Math.round((t - (h.lastOk || t)) / 1000)} s sin recibir ningún bloque (${h.fails} fallos): se rehace la conexión de descarga.`
    : `[${label}] ${h.fails} fallos seguidos: se rehace la conexión de descarga.`);
  h.lastReset = Date.now();
  h.fails = 0;
  h.resetting = (async () => {
    try { resetSenderPools(client); } catch (_) {}
    try { await resetExportedSenders(client); } catch (_) {}
    try { await ensureConnected(client); } catch (_) {}
  })().finally(() => { h.resetting = null; });
  return h.resetting;
}

/**
 * Descarga un bloque de 1 MiB (TG_CHUNK) con reintentos.
 * Mantiene la misma firma para stream.js y multiPartStream.js.
 */
export async function fetchTelegramChunk({ client, media, idx, fileSize, isClosed, label = 'stream', urgent = false }) {
  const closed = isClosed || (() => false);
  const h = healthOf(client);
  let floods = 0;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    if (closed()) return new Uint8Array(0);
    // Turno común con el resto de descargas (tgRateGate.js); false = se cerró mientras esperaba
    if (!(await acquire(client, { urgent, isClosed: closed }))) return new Uint8Array(0);
    let held = true;
    const done = () => { if (held) { held = false; release(client); } };
    try {
      if (closed()) { done(); return new Uint8Array(0); }
      if (h.resetting) await h.resetting;
      const last = attempt === RETRIES;
      // Las conexiones extra (tgSenderPool.js) no dependen del cliente principal: solo el último intento,
      // que va por la ruta clásica de GramJS, espera a que este reconecte (y no más de 8 s).
      if (last && typeof client?.connected === 'boolean' && !client.connected) {
        await withTimeout(ensureConnected(client), MAIN_RECONNECT_WAIT_MS, 'reconexión').catch(() => {});
      }
      // El último intento va por la ruta clásica de GramJS por si el problema es de las conexiones extra.
      const data = await downloadChunk(client, media, idx, fileSize, closed, last);
      if (closed()) { done(); return new Uint8Array(0); }
      const expected = Math.min(TG_CHUNK, Math.max(0, Number(fileSize) - idx * TG_CHUNK));
      if (!data?.length || (expected > 0 && data.length < expected)) {
        throw new Error(`Bloque ${idx} incompleto: ${data?.length || 0}/${expected || TG_CHUNK} bytes`);
      }
      done();
      h.fails = 0;
      h.lastOk = Date.now();
      return expected > 0 && data.length > expected ? data.slice(0, expected) : data;
    } catch (err) {
      if (closed()) { done(); return new Uint8Array(0); }
      // FLOOD_WAIT («A wait of N seconds is required»): se espera EXACTAMENTE lo que pide Telegram y se
      // repite el mismo bloque. No es un fallo de conexión: antes contaba como tal, se reintentaba antes
      // de tiempo (400 ms) y con 4 bloques así se rehacía la conexión entera, cortando todo lo demás.
      const flood = floodWaitSeconds(err);
      if (flood > 0) {
        // v0.9.91: el código real de Telegram (FLOOD_WAIT_n o FLOOD_PREMIUM_WAIT_n) va al log.
        // Una espera corta (≤ 2 s) la cumple SOLO este bloque, sin parar las demás descargas: antes cada
        // aviso paraba todo ~1,5 s y, con avisos cada 2 s, se perdía la mitad del tiempo.
        const code = String(err?.errorMessage || err?.message || 'FLOOD_WAIT').split(/\s/)[0];
        const pausedAll = noteFlood(client, flood, label, code);
        if (flood > MAX_FLOOD_WAIT_S || floods >= MAX_FLOOD_WAITS) { done(); throw err; }
        floods++;
        attempt--;
        if (!pausedAll && !err?.tgLaneFlood) {
          // Ruta GramJS (sin conexión propia que dejar en reposo): se espera con el turno ocupado.
          const until = Date.now() + flood * 1000 + 100 + Math.random() * 300;
          while (Date.now() < until && !closed()) {
            await new Promise(r => setTimeout(r, Math.min(250, Math.max(0, until - Date.now()))));
          }
        }
        done();
        continue;
      }
      done();
      h.fails++;
      console.warn(`[${label}] Error descargando bloque ${idx} (intento ${attempt}/${RETRIES}):`, err?.message || err);
      if (attempt === RETRIES) throw err;
      await maybeResetConnection(client, label);
      // -500 «No workers running» / -503: el servidor de Telegram está saturado; esperar un poco más.
      // Un timeout NO es saturación: la conexión que se atascó queda apartada (tgSenderPool.js) y el
      // reintento sale enseguida por otra, sin hacer esperar más al reproductor.
      const text = String(err?.message || err);
      const serverBusy = /No workers running|-50[03]/i.test(text);
      const delay = serverBusy ? 1500 * attempt : (/Timeout/i.test(text) ? 150 : 400 * attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  return new Uint8Array(0);
}
