// src/sports/eventsSources.js
// Configuración de fuentes de Eventos (canales, grupos o temas de Telegram) y lectura
// de los mensajes del día para extraer la agenda deportiva.
import { createKV } from '../core/kv.js';
import { expandMessageText, parseEventsFromText } from './eventsParser.js';

const kv = createKV();
export const EVENTS_SOURCES_KEY = 'sports_events_sources_v1';
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_MESSAGES_PER_SOURCE = 400;

let memoryCache = { dayKey: '', at: 0, events: [], errors: [] };

function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function sourceKey(src) {
  return src?.topicId ? `${src.id}_top_${src.topicId}` : String(src?.id ?? '');
}

export async function loadEventSources() {
  const list = await kv.get(EVENTS_SOURCES_KEY).catch(() => null);
  return Array.isArray(list) ? list.filter(s => s && s.id) : [];
}

export async function saveEventSources(list) {
  const clean = (Array.isArray(list) ? list : []).map(s => ({
    id: String(s.id),
    title: String(s.title || ''),
    accessHash: s.accessHash != null ? String(s.accessHash) : '',
    isChannel: Boolean(s.isChannel),
    isGroup: Boolean(s.isGroup),
    topicId: s.topicId ? Number(s.topicId) : null,
    topicTitle: s.topicTitle ? String(s.topicTitle) : '',
  }));
  await kv.set(EVENTS_SOURCES_KEY, clean);
  invalidateEventsCache();
  return clean;
}

export function invalidateEventsCache() {
  memoryCache = { dayKey: '', at: 0, events: [], errors: [] };
}

export function getCachedEvents() {
  if (memoryCache.dayKey !== todayKey()) return null;
  return memoryCache;
}

async function resolvePeer(tg, client, src) {
  const rawId = String(src.id).split('_top_')[0];
  const cleanId = rawId.replace(/^-100/, '').replace(/^-/, '');
  if (src.accessHash && src.accessHash !== '0' && tg?.peerOf) {
    try {
      const p = tg.peerOf({ id: cleanId, accessHash: src.accessHash, isGroup: src.isGroup });
      if (p) return p;
    } catch (_) {}
  }
  try {
    return await client.getInputEntity(rawId);
  } catch (_) {}
  try {
    return await client.getInputEntity(`-100${cleanId}`);
  } catch (_) {}
  if (tg?.peerOf) return tg.peerOf({ id: cleanId, accessHash: src.accessHash || '0', isGroup: src.isGroup });
  throw new Error('No se pudo resolver la fuente en Telegram');
}

function sortEvents(list) {
  return list.sort((a, b) => (a.minutes - b.minutes) || a.title.localeCompare(b.title, 'es'));
}

/** Combina eventos repetidos (misma hora y título) uniendo sus enlaces. */
function mergeDuplicates(events) {
  const map = new Map();
  for (const ev of events) {
    const key = `${ev.time}|${ev.title.toLowerCase().replace(/[^a-z0-9áéíóúñü]+/gi, '')}`;
    const prev = map.get(key);
    if (prev) {
      prev.links = [...new Set([...prev.links, ...ev.links])];
      if (!prev.competition && ev.competition) prev.competition = ev.competition;
      if (!prev.sources.includes(ev.sourceTitle)) prev.sources.push(ev.sourceTitle);
    } else {
      map.set(key, { ...ev, sources: [ev.sourceTitle] });
    }
  }
  return [...map.values()];
}

/**
 * Lee los mensajes de hoy de todas las fuentes y devuelve { events, errors }.
 * Usa caché en memoria de 5 minutos salvo force=true.
 */
export async function fetchTodayEvents(tg, { force = false, onProgress } = {}) {
  const cached = getCachedEvents();
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;

  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');
  const sources = await loadEventSources();
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const startSec = Math.floor(start.getTime() / 1000);

  const all = [];
  const errors = [];
  let idx = 0;
  for (const src of sources) {
    idx++;
    const name = src.topicTitle ? `${src.title} · ${src.topicTitle}` : src.title;
    onProgress?.({ index: idx, total: sources.length, name });
    try {
      const peer = await resolvePeer(tg, client, src);
      const opts = { limit: MAX_MESSAGES_PER_SOURCE };
      if (src.topicId) opts.replyTo = src.topicId;
      for await (const msg of client.iterMessages(peer, opts)) {
        if (!msg) continue;
        if (Number(msg.date || 0) < startSec) break;
        const text = expandMessageText(msg);
        if (!text || !/https?:\/\//i.test(text)) continue;
        for (const ev of parseEventsFromText(text)) {
          all.push({ ...ev, sourceKey: sourceKey(src), sourceTitle: name, messageId: msg.id });
        }
      }
    } catch (err) {
      console.warn('[eventos] Error leyendo fuente', name, err);
      errors.push({ name, message: err?.message || String(err) });
    }
  }

  memoryCache = { dayKey: todayKey(), at: Date.now(), events: sortEvents(mergeDuplicates(all)), errors };
  return memoryCache;
}
