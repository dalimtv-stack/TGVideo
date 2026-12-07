// src/sync/channelRecheck.js
/**
 * Revisión de UN solo canal cuando un vídeo no se encuentra al reproducirlo.
 *
 * Sustituye a la antigua comprobación por turnos en segundo plano (que reescaneaba canales
 * en cada arranque y penalizaba a los dispositivos con poca RAM). Ahora la biblioteca solo
 * se reescanea entera con «Actualizar biblioteca» completo, y si un vídeo ya no existe en
 * Telegram se revisa únicamente su canal:
 *   1. El reproductor llama a reportMissingFile(idCanal, archivo) y sigue con su error.
 *   2. Se escanea ese canal completo (una sola vez cada pocos minutos por canal).
 *   3. Se guarda la caché del canal, se anotan los borrados («gone») para que otro equipo
 *      no los resucite y se publica su índice compartido.
 *   4. Se avisa a la interfaz para quitar los vídeos desaparecidos sin recargar nada más.
 */
import { markRemoved, schedulePublish } from './libraryIndex.js';
import { parseChannelTitle } from '../library/channels.js';

const EVENT = 'tgvideo:file-missing';
const COOLDOWN_MS = 5 * 60 * 1000;

let deps = null; // { getClient, peerOf, kv, libKey, scanFiles, getChannels, onRemoved }
const lastCheck = new Map(); // idCanal → fecha de la última revisión
const running = new Map();   // idCanal → promesa en curso

function cleanId(id) {
  return String(id ?? '').split('_top_')[0].trim();
}

/** Lo llama el reproductor cuando el mensaje del vídeo ya no existe. Nunca lanza. */
export function reportMissingFile(channelId, file) {
  try {
    const chId = cleanId(channelId || file?.channel?.tgChannelId || file?.channel?.id);
    const messageId = Number(file?.messageId) || 0;
    if (!chId || chId.startsWith('ext-') || !/^-?\d+$/.test(chId) || !messageId) return;
    window.dispatchEvent(new CustomEvent(EVENT, { detail: { channelId: chId, messageId } }));
  } catch (_) {}
}

export function initChannelRecheck(d) {
  if (deps) { deps = d; return; }
  deps = d;
  window.addEventListener(EVENT, (ev) => {
    const { channelId } = ev?.detail || {};
    if (channelId) recheckChannel(channelId).catch(err => console.warn('[recheck] Revisión del canal falló', err?.message || err));
  });
}

function findChannel(chId) {
  const list = (typeof deps?.getChannels === 'function' ? deps.getChannels() : null) || [];
  return list.find(c => cleanId(c?.tgChannelId || c?.id) === chId || String(c?.id) === chId) || null;
}

/** Reescanea por completo un canal y corrige su caché. Devuelve los ids de mensaje eliminados. */
export function recheckChannel(channelId, { force = false } = {}) {
  const chId = cleanId(channelId);
  if (!deps || !chId) return Promise.resolve([]);
  if (running.has(chId)) return running.get(chId);
  if (!force && Date.now() - (lastCheck.get(chId) || 0) < COOLDOWN_MS) return Promise.resolve([]);
  lastCheck.set(chId, Date.now());

  const job = (async () => {
    const client = await deps.getClient();
    if (!client || typeof deps.scanFiles !== 'function') return [];
    const obj = await deps.kv.get(deps.libKey).catch(() => null);
    const entry = obj?.cache?.[chId];
    if (!entry?.files?.length) return [];
    // Mismo canal «enriquecido» que usa buildTitles (categoría, grupo…) para clasificar igual los vídeos.
    const ch = { ...(findChannel(chId) || entry.files[0]?.channel || { id: chId, title: entry.title }) };
    const parsed = parseChannelTitle(ch.title || entry.title);
    if (parsed) Object.assign(ch, { name: parsed.name, group: parsed.group, category: parsed.category, macro: !!parsed.macro, isYearContainer: !!parsed.isYearContainer, isSaga: !!parsed.isSaga });

    // Escaneo completo: si se corta a medias, scanFiles lanza y la caché queda como estaba.
    const files = await deps.scanFiles(client, deps.peerOf(ch), ch, 0);
    if (!Array.isArray(files) || !files.length) return []; // no fiarse de un canal vacío

    const top = Math.max(Number(entry.top) || 0, ...files.map(f => Number(f.messageId) || 0));
    const next = { top, title: entry.title, files: files.map(f => ({ ...f })) };
    if (Array.isArray(entry.gone)) next.gone = entry.gone.slice();
    const removed = markRemoved(entry, next);

    // Releer justo antes de guardar: otra parte de la app puede haber escrito mientras tanto.
    const fresh = await deps.kv.get(deps.libKey).catch(() => null);
    if (!fresh?.cache) return [];
    fresh.cache[chId] = next;
    await deps.kv.set(deps.libKey, fresh).catch(() => {});
    schedulePublish(5000);

    console.info(`[recheck] Canal ${entry.title}: ${removed.length} vídeo(s) ya no existen, ${files.length} vigentes.`);
    if (removed.length && typeof deps.onRemoved === 'function') {
      try { deps.onRemoved(chId, removed); } catch (_) {}
    }
    return removed;
  })().finally(() => running.delete(chId));

  running.set(chId, job);
  return job;
}

/** Quita de la lista de títulos los vídeos eliminados de un canal (y los títulos que se quedan vacíos). */
export function pruneTitles(titles, channelId, removedIds) {
  if (!Array.isArray(titles) || !removedIds?.length) return titles;
  const chId = cleanId(channelId);
  const gone = new Set(removedIds.map(Number));
  const isGone = (f) => gone.has(Number(f?.messageId)) && cleanId(f?.channel?.tgChannelId || f?.channel?.id) === chId;
  const out = [];
  for (const t of titles) {
    if (!Array.isArray(t?.archivos)) { out.push(t); continue; }
    if (!t.archivos.some(isGone)) { out.push(t); continue; }
    const archivos = t.archivos.filter(f => !isGone(f));
    if (archivos.length) out.push({ ...t, archivos });
  }
  return out;
}
