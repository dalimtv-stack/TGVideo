// src/library/uploadRefresh.js
/**
 * Refresco inmediato de la biblioteca después de publicar en un canal tgstorage propio
 * (subida desde Administrador o envío de una película/serie desde un canal externo).
 *
 * Antes cada publicación lanzaba la comprobación completa: releer todos los diálogos, la búsqueda
 * de canales y el índice compartido (varios segundos, riesgo de FloodWait y trabajo pesado en Android TV)
 * y, si ya había otra comprobación en marcha, esperar a que acabase. Ahora el aviso trae el canal y los
 * mensajes publicados: solo se leen los mensajes nuevos de esos canales y el resto sale de la caché local.
 *
 * Solo LEE Telegram. Nunca escribe en canales (y menos en canales externos).
 */
import { parseChannelTitle } from './channels.js';

export const UPLOAD_COMPLETED_EVENT = 'tgvideo:new-upload-completed';
const ALL = '*';

/** "-1001234" / 1234n / "1234_top_5" → "1234" (formato de los ids de la caché de la biblioteca). */
export function normalizeChannelId(id) {
  if (id == null) return '';
  const raw = typeof id === 'object' ? (id.tgChannelId || id.channelId || id.id || '') : id;
  return String(raw).split('_top_')[0].trim().replace(/^-100/, '').replace(/^-/, '');
}

/** Ids de mensaje válidos de lo que devuelve sendFile/sendMessage (mensaje, lista o número). */
export function sentMessageIds(sent) {
  const list = Array.isArray(sent) ? sent : [sent];
  return list.map(m => Number(typeof m === 'object' ? m?.id : m)).filter(n => Number.isFinite(n) && n > 0);
}

/** Avisa al resto de la app de que se ha publicado algo en un canal propio. */
export function notifyLibraryUpload({ channelId, messageIds = [], title = '' } = {}) {
  try {
    const ids = sentMessageIds(messageIds);
    window.dispatchEvent(new CustomEvent(UPLOAD_COMPLETED_EVENT, {
      detail: { channelId, messageId: ids[ids.length - 1] || null, messageIds: ids, title },
    }));
  } catch (_) {}
}

/**
 * Escucha los avisos de publicación, los agrupa (un lote de 20 episodios = una sola actualización)
 * y llama a run(targets) de uno en uno. targets: Map<channelId, Set<messageId>>; la clave '*' pide
 * la comprobación completa (aviso sin canal conocido).
 */
export function initUploadRefresh(run, { delayMs = 700 } = {}) {
  if (typeof window === 'undefined') return;
  const pending = new Map();
  let timer = null;
  let busy = false;

  const flush = async () => {
    if (busy || !pending.size) return;
    busy = true;
    const targets = new Map(pending);
    pending.clear();
    try { await run(targets); } catch (err) { console.warn('[uploadRefresh] Error actualizando la biblioteca:', err); }
    busy = false;
    if (pending.size) flush(); // llegaron más avisos mientras tanto
  };

  window.addEventListener(UPLOAD_COMPLETED_EVENT, (ev) => {
    const d = ev?.detail || {};
    const chId = normalizeChannelId(d.channelId);
    const key = chId || ALL;
    const set = pending.get(key) || new Set();
    sentMessageIds([d.messageId, ...(Array.isArray(d.messageIds) ? d.messageIds : [])]).forEach(n => set.add(n));
    pending.set(key, set);
    clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
  });
}

/**
 * Lista de canales para la actualización rápida: los ya conocidos, con el «último mensaje» de los
 * canales destino adelantado hasta lo publicado, para que buildTitles solo escanee esos mensajes nuevos.
 * Devuelve null cuando hace falta la comprobación completa (canal nuevo o sin caché, aviso sin canal…).
 */
export async function channelsForTargets({ client, peerOf, known, cache, extIds, targets }) {
  if (!client || !targets?.size || targets.has(ALL)) return null;
  const byId = new Map();
  for (const c of known || []) {
    const id = normalizeChannelId(c?.id);
    if (!id || extIds?.has(id) || !parseChannelTitle(c.title || '')) continue;
    byId.set(id, { ...c });
  }
  if (!byId.size) return null;
  for (const [chId, ids] of targets) {
    const ch = byId.get(chId);
    const prev = cache?.[chId] || cache?.[ch?.id];
    if (!ch || !prev?.files?.length) return null; // canal que esta caché no conoce: lectura completa
    let top = Math.max(0, ...ids);
    if (!top) {
      try {
        const [last] = await client.getMessages(peerOf(ch), { limit: 1 });
        top = Number(last?.id) || 0;
      } catch (_) {}
    }
    if (!top) return null;
    ch.top = Math.max(Number(ch.top) || 0, Number(prev.top) || 0, top);
  }
  return [...byId.values()];
}
