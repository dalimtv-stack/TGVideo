// src/player/multiPartStream.js
// Gestor de streaming para vídeos fragmentados en múltiples partes en Telegram.
// Traduce rangos de bytes globales de forma transparente a las partes y offsets correspondientes.
import bigInt from 'big-integer';
import { ensureConnected, resetExportedSenders } from '../core/telegram.js';

const PART = 512 * 1024; // 512 KB estándar de MTProto
const CACHE_PARTS_PER_STREAM = 32; // ~16 MB en caché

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
          cache: new Map(),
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

async function fetchPartChunkWithRetry(s, part, chunkIdx, retries = 3) {
  if (s.closed) return new Uint8Array(0);
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (s.closed) return new Uint8Array(0);
    try {
      if (s.client && typeof s.client.connected === 'boolean' && !s.client.connected) {
        await ensureConnected(s.client);
      }

      const chunkPromise = (async () => {
        for await (const chunk of s.client.iterDownload({
          file: part.media,
          offset: bigInt(chunkIdx * PART),
          requestSize: PART,
          limit: 1,
          fileSize: bigInt(part.size),
        })) {
          if (s.closed) return new Uint8Array(0);
          return new Uint8Array(chunk);
        }
        return new Uint8Array(0);
      })();

      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Timeout descargando chunk ${chunkIdx} de parte ${part.partNumber}`)), 14000);
      });

      return await Promise.race([chunkPromise, timeoutPromise]);
    } catch (err) {
      console.warn(`[multiPartStream] Error en descarga parte ${part.partNumber} chunk ${chunkIdx} (intento ${attempt}/${retries}):`, err?.message || err);
      if (s.closed) return new Uint8Array(0);
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 400 * attempt));
      if (s.client) {
        try {
          await resetExportedSenders(s.client);
          await ensureConnected(s.client);
        } catch (_) {}
      }
    }
  }
  return new Uint8Array(0);
}

function getChunkForPart(s, part, chunkIdx) {
  if (s.closed) return Promise.resolve(new Uint8Array(0));
  if (part.cache.has(chunkIdx)) {
    const p = part.cache.get(chunkIdx);
    part.cache.delete(chunkIdx);
    part.cache.set(chunkIdx, p);
    return p;
  }
  const p = fetchPartChunkWithRetry(s, part, chunkIdx);
  p.catch(() => part.cache.delete(chunkIdx));
  part.cache.set(chunkIdx, p);
  while (part.cache.size > CACHE_PARTS_PER_STREAM) {
    part.cache.delete(part.cache.keys().next().value);
  }
  return p;
}

async function readRangeFromSinglePart(s, part, partStart, partEnd) {
  if (s.closed) return new Uint8Array(0);
  const first = Math.floor(partStart / PART);
  const lastP = Math.floor(partEnd / PART);
  const chunks = await Promise.all(
    Array.from({ length: lastP - first + 1 }, (_, i) => getChunkForPart(s, part, first + i))
  );

  // Precargar el siguiente trozo si queda margen en la parte
  if (!s.closed && ((lastP + 1) * PART < part.size)) {
    getChunkForPart(s, part, lastP + 1);
  }

  const out = new Uint8Array(partEnd - partStart + 1);
  let pos = 0;
  chunks.forEach((chunk, i) => {
    const base = (first + i) * PART;
    const from = Math.max(0, partStart - base);
    const to = Math.min(chunk.length, partEnd - base + 1);
    if (to > from) {
      out.set(chunk.subarray(from, to), pos);
      pos += to - from;
    }
  });
  return out.subarray(0, pos).slice();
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

export function closeMultiPartStream(s) {
  const parts = s.multiPartContext?.parts || [];
  for (const p of parts) {
    p.cache?.clear?.();
  }
}
