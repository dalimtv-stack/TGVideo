// src/player/tgDownloadPool.js
// Descarga un bloque de Telegram con la ruta estable de GramJS.
// La implementación anterior hacía upload.getFile directamente por senders exportados:
// Telegram puede responder FileCdnRedirect y esa ruta no descifra/valida respuestas CDN.
// GramJS iterDownload gestiona su transporte y el tamaño de bloque compatible (512 KiB).
import bigInt from 'big-integer';
import { ensureConnected, resetExportedSenders } from '../core/telegram.js';

export const TG_CHUNK = 512 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const RETRIES = 3;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function downloadWithGramJs(client, media, idx, fileSize, isClosed) {
  const offset = bigInt(idx * TG_CHUNK);
  const chunks = [];
  const options = { file: media, offset, requestSize: TG_CHUNK, limit: 1 };
  if (Number(fileSize) > 0) options.fileSize = bigInt(Number(fileSize));
  const download = (async () => {
    for await (const chunk of client.iterDownload(options)) {
      if (isClosed()) return new Uint8Array(0);
      if (chunk?.length) chunks.push(new Uint8Array(chunk));
      break;
    }

    if (!chunks.length) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];
    const total = chunks.reduce((n, chunk) => n + chunk.length, 0);
    const result = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      result.set(chunk, at);
      at += chunk.length;
    }
    return result;
  })();
  return withTimeout(download, REQUEST_TIMEOUT_MS, `bloque ${idx} de Telegram`);
}

/**
 * Descarga un bloque de 512 KiB, reintentando errores transitorios y recuperando el sender.
 * Mantiene la misma firma que el pool anterior para no cambiar stream.js ni multiPartStream.js.
 */
export async function fetchTelegramChunk({ client, media, idx, fileSize, isClosed, label = 'stream' }) {
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    if (isClosed?.()) return new Uint8Array(0);
    try {
      if (typeof client?.connected === 'boolean' && !client.connected) {
        await ensureConnected(client);
      }
      return await downloadWithGramJs(client, media, idx, fileSize, isClosed || (() => false));
    } catch (err) {
      if (isClosed?.()) return new Uint8Array(0);
      console.warn(`[${label}] Error descargando bloque ${idx} (intento ${attempt}/${RETRIES}):`, err?.message || err);
      if (attempt === RETRIES) throw err;
      try {
        await resetExportedSenders(client);
      } catch (_) {}
      try {
        await ensureConnected(client, { forceResetSenders: true });
      } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 350 * attempt));
    }
  }
  return new Uint8Array(0);
}
