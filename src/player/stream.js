// src/player/stream.js
// Puente página <-> Service Worker: descarga de Telegram solo los trozos pedidos.
import { fetchTelegramChunk } from './tgDownloadPool.js';
import { setupMultiPartStream, readMultiPartRange, peekMultiPartRange, closeMultiPartStream } from './multiPartStream.js';
import { CHUNK as PART, createChunkStore, sliceChunks, sliceChunksView, setMediaSize } from './readAhead.js';
import { startStreamDiag, stopStreamDiag } from './streamDiag.js';

const streams = new Map(); // id -> { client, peer, media, size, mime, store: almacén con lectura anticipada, closed: boolean }
let listening = false;

export async function streamingAvailable() {
  if (!('serviceWorker' in navigator)) return false;
  try {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      // Primera visita: esperamos a que el SW tome el control (clients.claim)
      await new Promise((res) => {
        const t = setTimeout(res, 3000);
        navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); res(); }, { once: true });
      });
    }
    listen();
    return !!navigator.serviceWorker.controller;
  } catch (e) { console.warn('[stream] sin service worker', e); return false; }
}

function listen() {
  if (listening) return; listening = true;
  navigator.serviceWorker.addEventListener('message', async (ev) => {
    if (ev.data?.type !== 'tgstream') return;
    const port = ev.ports[0];
    const s = streams.get(ev.data.id);
    if (!s || s.closed) return port.postMessage({ error: 'stream desconocido o cerrado' });
    try {
      const start = ev.data.start, end = Math.min(ev.data.end, s.size - 1);
      if (start >= s.size) return port.postMessage({ size: s.size, mime: s.mime, data: new ArrayBuffer(0) });
      const data = await readRange(s, start, end);
      port.postMessage({ size: s.size, mime: s.mime, data: data.buffer }, [data.buffer]);
    } catch (e) { port.postMessage({ error: String(e?.message || e) }); }
  });
}

function fetchPartWithRetry(s, idx, urgent = false) {
  return fetchTelegramChunk({
    client: s.client, media: s.media, idx, fileSize: s.size,
    isClosed: () => s.closed, label: 'stream', urgent,
  });
}

function getStore(s) {
  // urgent (v0.9.89): el trozo lo espera el reproductor; pasa delante de la precarga (tgRateGate.js)
  if (!s.store) s.store = createChunkStore((idx, _lane, urgent) => fetchPartWithRetry(s, idx, urgent), s.size);
  return s.store;
}

export async function readRange(s, start, end, { view = false } = {}) {
  if (s.closed) return new Uint8Array(0);

  // Delegar en el gestor multipart si el vídeo está fragmentado en varias partes
  if (s.isMultiPart) {
    return await readMultiPartRange(s, start, end);
  }

  const store = getStore(s);
  const first = Math.floor(start / PART), lastP = Math.floor(end / PART);
  const pending = Array.from({ length: lastP - first + 1 }, (_, i) => store.get(first + i));
  // Lectura anticipada: varias descargas en paralelo por delante para que no haya cortes
  store.prefetch(lastP + 1);
  const parts = await Promise.all(pending);
  // view (v0.9.93, ExoPlayer): sin copia si el rango cabe en un trozo. El Service Worker NO la usa:
  // transfiere data.buffer y vaciaría el trozo guardado en la caché.
  return view ? sliceChunksView(parts, first, start, end) : sliceChunks(parts, first, start, end);
}

// Lectura puntual (capítulos, créditos): reutiliza trozos ya descargados y no desplaza la precarga
// del reproductor, para no robarle ancho de banda a la reproducción.
export async function peekRange(s, start, end) {
  if (!s || s.closed) return new Uint8Array(0);
  end = Math.min(end, s.size - 1);
  if (start > end) return new Uint8Array(0);
  if (s.isMultiPart) return await peekMultiPartRange(s, start, end);
  const store = getStore(s);
  const first = Math.floor(start / PART), lastP = Math.floor(end / PART);
  const parts = await Promise.all(Array.from({ length: lastP - first + 1 }, (_, i) => store.peek(first + i)));
  return sliceChunks(parts, first, start, end);
}

export function getStream(id) {
  return streams.get(id);
}

export function openStream({ client, peer, media, size, mime, name = 'video', file }) {
  const id = Math.random().toString(36).slice(2);
  const isMultiPart = Boolean(file?.isMultiPart || file?.partIds?.length || file?.multiPart);
  const streamData = {
    id,
    client,
    peer,
    media,
    size: Number(size) || 0,
    mime,
    name,
    file,
    isMultiPart,
    store: null,
    closed: false
  };

  if (isMultiPart) {
    setupMultiPartStream(streamData);
  }

  streams.set(id, streamData);
  setMediaSize(streamData.size);   // v0.9.91: para calcular los Mbps que necesita el vídeo (log)
  startStreamDiag();
  return {
    id,
    url: `/tgstream/${id}/${encodeURIComponent(name)}`,
    close: () => {
      if (!streamData.closed) { stopStreamDiag(); setMediaSize(0); }
      streamData.closed = true;
      streamData.store?.clear();
      if (streamData.isMultiPart) {
        closeMultiPartStream(streamData);
      }
      streams.delete(id);
      // v0.9.69: ya NO se tira la conexión con el DC de los vídeos al cerrar. Antes cada cierre la
      // desconectaba (resetExportedSenders) y el siguiente vídeo empezaba en frío, reconectando antes
      // del primer bloque (log del 08/12: «Disconnecting… vesta-1» antes de cada reproducción).
      // Las descargas pendientes de este vídeo se abandonan solas (isClosed) y GramJS libera la
      // conexión por su cuenta si nadie la vuelve a usar. Si la conexión se estropea, la rehace
      // tgDownloadPool.js tras varios fallos seguidos.
    }
  };
}
