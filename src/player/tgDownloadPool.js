// src/player/tgDownloadPool.js
// Descarga un bloque de 512 KiB de Telegram con la ruta estable de GramJS (iterDownload).
//
// Importante: todas las descargas de un vídeo comparten UNA conexión con el centro de datos de
// Telegram. Antes, cuando un solo bloque fallaba o tardaba, se reiniciaba esa conexión
// (resetExportedSenders): eso cortaba TODAS las descargas en curso, que a su vez fallaban y volvían
// a reiniciarla. Esa cadena de reinicios era la que dejaba el vídeo parado con «Telegram va lento».
// Ahora un fallo aislado solo reintenta su bloque, y la conexión se rehace únicamente si fallan
// varios bloques seguidos, como mucho una vez cada 20 s.
import bigInt from 'big-integer';
import { ensureConnected, resetExportedSenders } from '../core/telegram.js';

export const TG_CHUNK = 512 * 1024;
const REQUEST_TIMEOUT_MS = 30000;     // con varias descargas en la misma conexión, 15 s se quedaba corto
const RETRIES = 4;
const FAILS_BEFORE_RESET = 4;         // fallos seguidos (de cualquier bloque) antes de rehacer la conexión
const MIN_RESET_INTERVAL_MS = 20000;

const health = new WeakMap(); // client -> { fails, lastReset, resetting }

function healthOf(client) {
  let h = health.get(client);
  if (!h) { h = { fails: 0, lastReset: 0, resetting: null }; health.set(client, h); }
  return h;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function downloadWithGramJs(client, media, idx, fileSize, isClosed) {
  const options = { file: media, offset: bigInt(idx * TG_CHUNK), requestSize: TG_CHUNK, limit: 1 };
  if (Number(fileSize) > 0) options.fileSize = bigInt(Number(fileSize));
  const download = (async () => {
    for await (const chunk of client.iterDownload(options)) {
      if (isClosed()) return new Uint8Array(0);
      return chunk?.length ? new Uint8Array(chunk) : new Uint8Array(0);
    }
    return new Uint8Array(0);
  })();
  return withTimeout(download, REQUEST_TIMEOUT_MS, `bloque ${idx} de Telegram`);
}

/** Rehace la conexión de descarga solo si hay muchos fallos seguidos y no se ha hecho hace poco. */
async function maybeResetConnection(client, label) {
  const h = healthOf(client);
  if (h.resetting) return h.resetting;
  if (h.fails < FAILS_BEFORE_RESET || Date.now() - h.lastReset < MIN_RESET_INTERVAL_MS) return;
  console.warn(`[${label}] ${h.fails} fallos seguidos: se rehace la conexión de descarga.`);
  h.lastReset = Date.now();
  h.fails = 0;
  h.resetting = (async () => {
    try { await resetExportedSenders(client); } catch (_) {}
    try { await ensureConnected(client); } catch (_) {}
  })().finally(() => { h.resetting = null; });
  return h.resetting;
}

/**
 * Descarga un bloque de 512 KiB con reintentos.
 * Mantiene la misma firma para stream.js y multiPartStream.js.
 */
export async function fetchTelegramChunk({ client, media, idx, fileSize, isClosed, label = 'stream' }) {
  const closed = isClosed || (() => false);
  const h = healthOf(client);
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    if (closed()) return new Uint8Array(0);
    try {
      if (h.resetting) await h.resetting;
      if (typeof client?.connected === 'boolean' && !client.connected) await ensureConnected(client);
      const data = await downloadWithGramJs(client, media, idx, fileSize, closed);
      h.fails = 0;
      return data;
    } catch (err) {
      if (closed()) return new Uint8Array(0);
      h.fails++;
      console.warn(`[${label}] Error descargando bloque ${idx} (intento ${attempt}/${RETRIES}):`, err?.message || err);
      if (attempt === RETRIES) throw err;
      await maybeResetConnection(client, label);
      await new Promise(resolve => setTimeout(resolve, 400 * attempt));
    }
  }
  return new Uint8Array(0);
}
