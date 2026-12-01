// src/player/readAhead.js
// Almacén de trozos con lectura anticipada (read-ahead) para el streaming desde Telegram.
//
// Por qué existe: antes solo se pedía 1 trozo de 512 KB por delante de lo que reproducía el vídeo.
// En archivos de mucho bitrate (remux 4K de 30 GB ≈ 4-8 MB/s) eso no daba la velocidad necesaria:
// el reproductor vaciaba el búfer en ~3 s y se paraba ~2 s esperando la siguiente petición.
// Ahora se mantienen varias descargas en paralelo y una ventana de ~16 MB por delante.
// Lo usan los tres reproductores (ArtPlayer, nativo y ExoPlayer) porque todos leen de stream.js.

export const CHUNK = 512 * 1024;   // tamaño de petición a upload.getFile (válido en GramJS)
const AHEAD_CHUNKS = 32;           // ~16 MB por delante de la posición de reproducción
const MAX_PREFETCH_INFLIGHT = 8;   // descargas anticipadas simultáneas
const MAX_CACHED = 56;             // ~28 MB en memoria por archivo (parte)
const KEEP_BEHIND = 4;             // trozos ya leídos que se conservan (pequeños retrocesos)

/**
 * @param {(idx:number)=>Promise<Uint8Array>} fetchChunk descarga el trozo idx (con reintentos)
 * @param {number} totalSize tamaño del archivo en bytes
 */
export function createChunkStore(fetchChunk, totalSize) {
  const cache = new Map();   // idx -> Promise<Uint8Array>
  const queue = [];          // índices pendientes de precarga
  let inflight = 0;
  let pos = 0;               // último trozo pedido por el reproductor
  let closed = false;
  const numChunks = Math.max(1, Math.ceil((Number(totalSize) || 0) / CHUNK));

  const inWindow = (idx) => idx >= pos - KEEP_BEHIND && idx <= pos + AHEAD_CHUNKS + 2;

  function evict() {
    if (cache.size <= MAX_CACHED) return;
    // Primero lo que queda por detrás; después lo más lejano por delante
    const keys = [...cache.keys()].sort((a, b) => a - b);
    for (const k of keys) {
      if (cache.size <= MAX_CACHED) return;
      if (k < pos - KEEP_BEHIND) cache.delete(k);
    }
    for (let i = keys.length - 1; i >= 0 && cache.size > MAX_CACHED; i--) {
      if (keys[i] > pos + AHEAD_CHUNKS) cache.delete(keys[i]);
    }
  }

  function start(idx) {
    const p = Promise.resolve().then(() => fetchChunk(idx));
    p.catch(() => cache.delete(idx));
    cache.set(idx, p);
    return p;
  }

  function pump() {
    while (!closed && inflight < MAX_PREFETCH_INFLIGHT && queue.length) {
      const idx = queue.shift();
      if (cache.has(idx) || !inWindow(idx)) continue; // tras un salto, se descarta lo que ya no sirve
      inflight++;
      start(idx).catch(() => {}).finally(() => { inflight--; pump(); });
    }
  }

  return {
    numChunks,
    /** Trozo pedido por el reproductor: tiene prioridad sobre la cola de precarga. */
    get(idx) {
      if (closed) return Promise.resolve(new Uint8Array(0));
      pos = idx;
      const p = cache.get(idx) || start(idx);
      evict();
      return p;
    },
    /** Encola la ventana de lectura anticipada a partir de fromIdx. */
    prefetch(fromIdx, count = AHEAD_CHUNKS) {
      if (closed) return;
      queue.length = 0; // la posición manda: se recalcula la cola entera
      const last = Math.min(numChunks - 1, fromIdx + count - 1);
      for (let i = fromIdx; i <= last; i++) if (!cache.has(i)) queue.push(i);
      pump();
    },
    /** Cuántos trozos quedan por precargar (para encadenar con la siguiente parte). */
    remainingAfter(idx) { return numChunks - 1 - idx; },
    clear() { closed = true; queue.length = 0; cache.clear(); },
    isClosed() { return closed; },
  };
}

/** Copia a un único Uint8Array el rango [start, end] a partir de los trozos descargados. */
export function sliceChunks(chunks, firstIdx, start, end) {
  const out = new Uint8Array(end - start + 1);
  let pos = 0;
  chunks.forEach((c, i) => {
    const base = (firstIdx + i) * CHUNK;
    const from = Math.max(0, start - base);
    const to = Math.min(c.length, end - base + 1);
    if (to > from) { out.set(c.subarray(from, to), pos); pos += to - from; }
  });
  return pos === out.length ? out : out.slice(0, pos);
}
