// src/sports/eventsSources.js
// Configuración de fuentes de Eventos (canales, grupos o temas de Telegram) y lectura
// de los mensajes del día para extraer la agenda deportiva.
import { createKV } from '../core/kv.js';
import { expandMessageText, parseEventsFromText } from './eventsParser.js';

const kv = createKV();
export const EVENTS_SOURCES_KEY = 'sports_events_sources_v1';
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_MESSAGES_PER_SOURCE = 600;

// ============================================================================
// CONFIGURACIÓN RÁPIDA DE PRUEBAS / DEBUG DE FECHAS
// Para buscar eventos de días pasados (ej. fin de semana 28 y 29 de noviembre 2026):
//   export const TEST_DATE_RANGE = { from: '2026-11-28', to: '2026-11-29' };
// Para volver al comportamiento normal (buscar sólo mensajes de hoy):
//   export const TEST_DATE_RANGE = null;
//
// También se puede activar/desactivar dinámicamente desde consola o localStorage:
//   localStorage.setItem('tgvideo_events_date_range', JSON.stringify({ from: '2026-11-28', to: '2026-11-29' }))
// y para volver a la normalidad:
//   localStorage.removeItem('tgvideo_events_date_range')
// ============================================================================
export const TEST_DATE_RANGE = { from: '2026-11-28', to: '2026-11-29' };

let memoryCache = { dayKey: '', at: 0, events: [], errors: [] };

export function getEffectiveDateRange() {
  let range = TEST_DATE_RANGE;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const stored = window.localStorage.getItem('tgvideo_events_date_range');
      if (stored) range = JSON.parse(stored);
    } catch (_) {}
  }
  if (range?.from) {
    const fromParts = String(range.from).split('-').map(Number);
    const toParts = range.to ? String(range.to).split('-').map(Number) : fromParts;
    const start = new Date(fromParts[0], (fromParts[1] || 1) - 1, fromParts[2] || 1, 0, 0, 0);
    const end = new Date(toParts[0], (toParts[1] || 1) - 1, toParts[2] || 1, 23, 59, 59);
    return {
      key: `range_${range.from}_${range.to || range.from}`,
      from: range.from,
      to: range.to || range.from,
      startSec: Math.floor(start.getTime() / 1000),
      endSec: Math.floor(end.getTime() / 1000),
      isTest: true,
    };
  }
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return {
    key: `${start.getFullYear()}-${start.getMonth() + 1}-${start.getDate()}`,
    startSec: Math.floor(start.getTime() / 1000),
    endSec: Infinity,
    isTest: false,
  };
}

export function getDateRangeLabel() {
  const range = getEffectiveDateRange();
  if (range.isTest) {
    return `${range.from} al ${range.to} (Modo Pruebas)`;
  }
  return new Date().toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
}

function todayKey() {
  return getEffectiveDateRange().key;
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
 * Lee los mensajes de las fuentes dentro del rango de fechas activo y devuelve { events, errors }.
 * Usa caché en memoria de 5 minutos salvo force=true.
 */
export async function fetchTodayEvents(tg, { force = false, onProgress } = {}) {
  const cached = getCachedEvents();
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;

  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');
  const sources = await loadEventSources();
  const range = getEffectiveDateRange();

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
        const msgDate = Number(msg.date || 0);
        if (msgDate < range.startSec) break;
        if (msgDate > range.endSec) continue;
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

  memoryCache = { dayKey: range.key, at: Date.now(), events: sortEvents(mergeDuplicates(all)), errors };
  return memoryCache;
}
