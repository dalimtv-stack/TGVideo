// src/player/multiPartStream.js
// Gestor de streaming para vídeos fragmentados en múltiples partes en Telegram.
// Traduce rangos de bytes globales de forma transparente a las partes y offsets correspondientes.
import { ensureConnected } from '../core/telegram.js';
import { fetchTelegramChunk } from './tgDownloadPool.js';
import { CHUNK as PART, createChunkStore, sliceChunks } from './readAhead.js';

export function setupMultiPartStream(s) {
  s.multiPartContext = {
    isReady: false,
    readyPromise: null,
    parts: [],
    partIds: Array.isArray(s.file?.partIds) ? s.file.partIds : [],
    manifest: s.file?.multiPart || null,
  };
}

export async function ensureMultiPartReady(s) {
  if (s.closed) return;
  const ctx = s.multiPartContext;
  if (!ctx) return;
  if (ctx.isReady && ctx.parts?.length) return;

  if (!ctx.readyPromise) {
    ctx.readyPromise = (async () => {
      await ensureConnected(s.client);

      // Si no tenemos la lista de IDs de partes en el caption, leemos el manifiesto .tgv.json
      if ((!ctx.partIds || !ctx.partIds.length) && !ctx.manifest && s.media) {
        try {
          const buffer = await s.client.downloadMedia(s.media, { workers: 1 });
          if (buffer) {
            const text = new TextDecoder('utf-8').decode(buffer);
            ctx.manifest = JSON.parse(text);
          }
        } catch (e) {
          console.warn('[multiPartStream] Error leyendo archivo de manifiesto JSON:', e?.message || e);
        }
      }

      // Si tenemos manifiesto, extraemos las partes y sus messageId
      let partEntries = [];
      if (ctx.manifest?.parts && Array.isArray(ctx.manifest.parts)) {
        partEntries = ctx.manifest.parts;
      } else if (ctx.partIds?.length) {
        partEntries = ctx.partIds.map((id, idx) => ({ part: idx + 1, messageId: id }));
      }

      if (!partEntries.length) {
        throw new Error('No se encontraron partes para este vídeo fragmentado.');
      }

      const msgIds = partEntries.map(p => p.messageId).filter(Boolean);
      const messages = await s.client.getMessages(s.peer, { ids: msgIds });

      let currentOffset = 0;
      const resolvedParts = [];

      for (let i = 0; i < partEntries.length; i++) {
        const entry = partEntries[i];
        const msg = messages.find(m => m && m.id === entry.messageId) || messages[i];
        if (!msg || !msg.media) {
          throw new Error(`Parte ${entry.part || i + 1} (mensaje ${entry.messageId}) no encontrada en Telegram.`);
        }
        const doc = msg.document || msg.media.document;
        const partSize = Number(entry.size || doc?.size?.toString?.() || doc?.size || 0);
        if (partSize <= 0) {
          throw new Error(`Parte ${entry.part || i + 1} tiene un tamaño inválido (${partSize} bytes).`);
        }

        resolvedParts.push({
          index: i,
          partNumber: entry.part || i + 1,
          messageId: msg.id,
          media: msg.media,
          size: partSize,
          offsetStart: currentOffset,
          offsetEnd: currentOffset + partSize - 1,
          store: null,
        });
        currentOffset += partSize;
      }

      ctx.parts = resolvedParts;
      ctx.isReady = true;
      // Actualizar tamaño total exacto acumulado
      if (currentOffset > 0) {
        s.size = currentOffset;
      }
    })();
  }

  await ctx.readyPromise;
}

// Una parte que no se lee durante este tiempo (y no es la actual ni la siguiente) se libera.
const PART_IDLE_MS = 20000;

function storeOf(s, part) {
  if (!part.store) {
    // isClosed mira ESTE almacén: si se libera la parte, sus descargas en curso se abandonan en el
    // siguiente reintento en vez de seguir gastando la conexión con datos que nadie va a usar.
    let st = null;
    // urgent (v0.9.89): el trozo lo espera el reproductor; pasa delante de la precarga (tgRateGate.js)
    st = createChunkStore((idx, _lane, urgent) => fetchTelegramChunk({
      client: s.client, media: part.media, idx, fileSize: part.size,
      isClosed: () => s.closed || !st || st.isClosed(),
      label: `multiPartStream parte ${part.partNumber}`, urgent: !!urgent,
    }), part.size);
    part.store = st;
  }
  return part.store;
}

/**
 * Libera las partes que ya no se usan. Antes se vaciaba TODO lo que no fuera la parte actual o la
 * siguiente en cada lectura: ExoPlayer lee a la vez el índice del vídeo (al final del archivo, última
 * parte) y la reproducción (primera parte), así que cada lectura borraba la otra parte con sus descargas
 * a medias y se volvía a descargar lo mismo una y otra vez. Ahora solo se libera lo que lleva un rato
 * sin leerse.
 */
function releaseOtherParts(s, part) {
  const t = Date.now();
  part.lastRead = t;
  for (const p of s.multiPartContext?.parts || []) {
    if (p === part || p.index === part.index + 1 || !p.store) continue;
    if (t - (p.lastRead || 0) < PART_IDLE_MS) continue;
    p.store.clear(); p.store = null;
  }
}

async function readRangeFromSinglePart(s, part, partStart, partEnd) {
  if (s.closed) return new Uint8Array(0);
  releaseOtherParts(s, part);
  const store = storeOf(s, part);
  const first = Math.floor(partStart / PART);
  const lastP = Math.floor(partEnd / PART);
  const pending = Array.from({ length: lastP - first + 1 }, (_, i) => store.get(first + i));

  // Lectura anticipada en paralelo; cerca del final de la parte se empieza ya la siguiente
  store.prefetch(lastP + 1);
  const left = store.remainingAfter(lastP);
  const next = s.multiPartContext?.parts?.[part.index + 1];
  if (next && left < 32) storeOf(s, next).prefetch(0, 32 - left);

  const chunks = await Promise.all(pending);
  return sliceChunks(chunks, first, partStart, partEnd);
}

export async function readMultiPartRange(s, start, end) {
  if (s.closed) return new Uint8Array(0);
  await ensureMultiPartReady(s);
  if (s.closed) return new Uint8Array(0);

  const totalSize = s.size || 0;
  const clampedEnd = Math.min(end, totalSize > 0 ? totalSize - 1 : end);
  if (start > clampedEnd) return new Uint8Array(0);

  const parts = s.multiPartContext?.parts || [];
  if (!parts.length) return new Uint8Array(0);

  // Filtrar las partes que se solapan con [start, clampedEnd]
  const activeParts = parts.filter(p => p.offsetStart <= clampedEnd && p.offsetEnd >= start);
  if (!activeParts.length) return new Uint8Array(0);

  // En la inmensa mayoría de peticiones (99.9%), el rango cae dentro de una sola parte
  if (activeParts.length === 1) {
    const p = activeParts[0];
    const pStart = Math.max(0, start - p.offsetStart);
    const pEnd = Math.min(p.size - 1, clampedEnd - p.offsetStart);
    return await readRangeFromSinglePart(s, p, pStart, pEnd);
  }

  // Si el rango cruza la frontera entre dos o más partes:
  const totalLength = clampedEnd - start + 1;
  const out = new Uint8Array(totalLength);
  let destOffset = 0;

  for (const part of activeParts) {
    if (s.closed) return new Uint8Array(0);
    const pStart = Math.max(0, start - part.offsetStart);
    const pEnd = Math.min(part.size - 1, clampedEnd - part.offsetStart);
    if (pEnd < pStart) continue;

    const chunk = await readRangeFromSinglePart(s, part, pStart, pEnd);
    out.set(chunk, destOffset);
    destOffset += chunk.length;
  }

  return out.subarray(0, destOffset);
}

/** Lectura puntual sin precarga ni liberación de partes (capítulos y créditos). */
export async function peekMultiPartRange(s, start, end) {
  if (s.closed) return new Uint8Array(0);
  await ensureMultiPartReady(s);
  const parts = s.multiPartContext?.parts || [];
  const clampedEnd = Math.min(end, (s.size || end + 1) - 1);
  const out = [];
  for (const part of parts) {
    if (s.closed) return new Uint8Array(0);
    if (part.offsetStart > clampedEnd || part.offsetEnd < start) continue;
    const pStart = Math.max(0, start - part.offsetStart);
    const pEnd = Math.min(part.size - 1, clampedEnd - part.offsetStart);
    if (pEnd < pStart) continue;
    const store = storeOf(s, part);
    const first = Math.floor(pStart / PART), lastP = Math.floor(pEnd / PART);
    const chunks = await Promise.all(Array.from({ length: lastP - first + 1 }, (_, i) => store.peek(first + i)));
    out.push(sliceChunks(chunks, first, pStart, pEnd));
  }
  if (out.length === 1) return out[0];
  const total = out.reduce((n, c) => n + c.length, 0);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of out) { merged.set(c, off); off += c.length; }
  return merged;
}

export function closeMultiPartStream(s) {
  const parts = s.multiPartContext?.parts || [];
  for (const p of parts) {
    p.store?.clear?.();
    p.store = null;
  }
}
