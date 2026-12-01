// src/sports/eventsSources.js
// Gestión centralizada de fuentes y almacenamiento de Eventos en Telegram.
// Sincroniza los mensajes de las fuentes configuradas hacia el canal único
// "Eventos::Deportes::tgstorage" evitando duplicados y leyendo también cualquier
// evento añadido manualmente a dicho canal.

import { Api } from 'telegram';
import { createKV } from '../core/kv.js';
import { expandMessageText, parseEventsFromText } from './eventsParser.js';

const kv = createKV();
export const EVENTS_SOURCES_KEY = 'sports_events_sources_v1';
export const EVENTS_STORAGE_CHANNEL_TITLE = 'Eventos::Deportes::tgstorage';
const STORAGE_CHANNEL_KEY = 'tgvideo_events_storage_channel_v1';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_MESSAGES_PER_SOURCE = 600;
const MAX_STORAGE_SCAN_MESSAGES = 400;

// ============================================================================
// CONFIGURACIÓN RÁPIDA DE PRUEBAS / DEBUG DE FECHAS
// ============================================================================
export const TEST_DATE_RANGE = null;

let memoryCache = { dayKey: '', at: 0, events: [], errors: [], storageChannel: null };
let cachedStorageChannel = null;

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
  return Array.isArray(list) ? list.filter(s => s && s.id && s.title !== EVENTS_STORAGE_CHANNEL_TITLE) : [];
}

export async function saveEventSources(list) {
  const clean = (Array.isArray(list) ? list : [])
    .filter(s => s && s.title !== EVENTS_STORAGE_CHANNEL_TITLE)
    .map(s => ({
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
  memoryCache = { dayKey: '', at: 0, events: [], errors: [], storageChannel: null };
}

export function getCachedEvents() {
  if (memoryCache.dayKey !== todayKey()) return null;
  return memoryCache;
}

async function resolvePeer(tg, client, src) {
  if (!src) throw new Error('Fuente no especificada');
  const rawId = String(src.id).split('_top_')[0];
  const cleanId = rawId.replace(/^-100/, '').replace(/^-/, '');
  const hash = src.accessHash || src.hash || '0';
  if (hash && hash !== '0' && tg?.peerOf) {
    try {
      const p = tg.peerOf({ id: cleanId, accessHash: hash, isGroup: src.isGroup });
      if (p) return p;
    } catch (_) {}
  }
  try {
    return await client.getInputEntity(rawId);
  } catch (_) {}
  try {
    return await client.getInputEntity(`-100${cleanId}`);
  } catch (_) {}
  if (tg?.peerOf) return tg.peerOf({ id: cleanId, accessHash: hash, isGroup: src.isGroup });
  throw new Error('No se pudo resolver la entidad en Telegram');
}

/**
 * Busca o crea el canal propio "Eventos::Deportes::tgstorage" para almacenamiento unificado.
 */
export async function findOrCreateEventsStorageChannel(tg, client) {
  if (cachedStorageChannel?.id && cachedStorageChannel?.hash && cachedStorageChannel.hash !== 'undefined') {
    return cachedStorageChannel;
  }
  try {
    const stored = await kv.get(STORAGE_CHANNEL_KEY).catch(() => null);
    if (stored?.id && stored?.hash && stored.hash !== 'undefined' && stored.hash !== 'null') {
      cachedStorageChannel = stored;
      return cachedStorageChannel;
    }
  } catch (_) {}

  if (!client) return null;

  // 1. Buscar en diálogos activos
  try {
    const dialogs = await Promise.race([
      client.getDialogs({ limit: 120 }),
      new Promise(r => setTimeout(() => r([]), 4500)),
    ]);
    for (const d of (dialogs || [])) {
      const entity = d.entity;
      if (
        (entity?.className === 'Channel' || entity?.className === 'Chat' || d.isChannel || d.isGroup) &&
        (entity?.title === EVENTS_STORAGE_CHANNEL_TITLE || d.title === EVENTS_STORAGE_CHANNEL_TITLE)
      ) {
        cachedStorageChannel = {
          id: String(entity.id || d.id),
          hash: (entity?.accessHash && String(entity.accessHash) !== 'undefined') ? String(entity.accessHash) : '0',
          title: entity?.title || d.title || EVENTS_STORAGE_CHANNEL_TITLE,
          isChannel: true,
        };
        await kv.set(STORAGE_CHANNEL_KEY, cachedStorageChannel).catch(() => {});
        return cachedStorageChannel;
      }
    }
  } catch (e) {
    console.warn('[eventos] Error buscando canal en dialogs', e);
  }

  // 2. Buscar en archivados
  try {
    const archived = await Promise.race([
      client.getDialogs({ archived: true, limit: 120 }),
      new Promise(r => setTimeout(() => r([]), 4000)),
    ]);
    for (const d of (archived || [])) {
      const entity = d.entity;
      if (
        (entity?.className === 'Channel' || entity?.className === 'Chat' || d.isChannel || d.isGroup) &&
        (entity?.title === EVENTS_STORAGE_CHANNEL_TITLE || d.title === EVENTS_STORAGE_CHANNEL_TITLE)
      ) {
        cachedStorageChannel = {
          id: String(entity.id || d.id),
          hash: (entity?.accessHash && String(entity.accessHash) !== 'undefined') ? String(entity.accessHash) : '0',
          title: entity?.title || d.title || EVENTS_STORAGE_CHANNEL_TITLE,
          isChannel: true,
        };
        await kv.set(STORAGE_CHANNEL_KEY, cachedStorageChannel).catch(() => {});
        return cachedStorageChannel;
      }
    }
  } catch (e) {
    console.warn('[eventos] Error buscando canal en archivados', e);
  }

  // 3. Buscar mediante contacts.Search
  try {
    const searchRes = await Promise.race([
      client.invoke(new Api.contacts.Search({ q: EVENTS_STORAGE_CHANNEL_TITLE, limit: 10 })),
      new Promise(r => setTimeout(() => r({ chats: [] }), 3500)),
    ]);
    const found = (searchRes?.chats || []).find(c => c.title === EVENTS_STORAGE_CHANNEL_TITLE);
    if (found) {
      cachedStorageChannel = {
        id: String(found.id),
        hash: (found.accessHash && String(found.accessHash) !== 'undefined') ? String(found.accessHash) : '0',
        title: found.title,
        isChannel: true,
      };
      await kv.set(STORAGE_CHANNEL_KEY, cachedStorageChannel).catch(() => {});
      return cachedStorageChannel;
    }
  } catch (e) {
    console.warn('[eventos] Búsqueda de canal de eventos falló', e);
  }

  // 4. Crear el canal privado si no existe
  try {
    const res = await client.invoke(
      new Api.channels.CreateChannel({
        title: EVENTS_STORAGE_CHANNEL_TITLE,
        about: 'Canal de almacenamiento centralizado de eventos deportivos de TGVideo (no eliminar)',
        broadcast: true,
        megagroup: false,
      })
    );
    const chat = res?.chats?.[0];
    if (chat) {
      cachedStorageChannel = {
        id: String(chat.id),
        hash: (chat.accessHash && String(chat.accessHash) !== 'undefined') ? String(chat.accessHash) : '0',
        title: chat.title || EVENTS_STORAGE_CHANNEL_TITLE,
        isChannel: true,
      };
      await kv.set(STORAGE_CHANNEL_KEY, cachedStorageChannel).catch(() => {});
      return cachedStorageChannel;
    }
  } catch (err) {
    console.error('[eventos] Error creando canal Eventos::Deportes::tgstorage:', err);
  }

  return cachedStorageChannel;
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
      if (ev.sourceTitle && !prev.sources.includes(ev.sourceTitle)) prev.sources.push(ev.sourceTitle);
      if (ev.isManual) prev.isManual = true;
    } else {
      map.set(key, { ...ev, sources: [ev.sourceTitle || 'Eventos'] });
    }
  }
  return [...map.values()];
}

function chunkText(text, maxLen = 3900) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let cut = remaining.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.5) cut = maxLen;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  return chunks;
}

function eventFingerprint(ev) {
  return `${ev.time}|${ev.title.toLowerCase().replace(/[^a-z0-9áéíóúñü]+/gi, '')}`;
}

/**
 * Añade un evento o mensaje manual directamente al canal Eventos::Deportes::tgstorage.
 */
export async function addManualEventToStorage(tg, text) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('El texto del evento no puede estar vacío');
  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');

  const storage = await findOrCreateEventsStorageChannel(tg, client);
  if (!storage) throw new Error(`No se pudo acceder al canal ${EVENTS_STORAGE_CHANNEL_TITLE}`);

  const peer = await resolvePeer(tg, client, storage);
  const sent = await client.sendMessage(peer, {
    message: clean,
    linkPreview: false,
  });

  invalidateEventsCache();
  return sent;
}

/**
 * Sincroniza y lee los eventos del día:
 * 1. Lee Eventos::Deportes::tgstorage (eventos manuales y copias previas con tag #tgsrc_).
 * 2. Lee las fuentes configuradas y copia los nuevos mensajes hacia Eventos::Deportes::tgstorage sin duplicados.
 * 3. Une y deduplica todos los eventos para la vista.
 */
export async function fetchTodayEvents(tg, { force = false, onProgress } = {}) {
  const cached = getCachedEvents();
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;

  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');
  const sources = await loadEventSources();
  const range = getEffectiveDateRange();

  const allEvents = [];
  const errors = [];
  const copiedRefs = new Set();
  const existingFingerprints = new Set();

  onProgress?.({ index: 0, total: sources.length + 1, name: 'Canal central Eventos::Deportes::tgstorage' });

  // 1. Obtener o crear canal de almacenamiento centralizado
  let storage = null;
  let storagePeer = null;
  try {
    storage = await findOrCreateEventsStorageChannel(tg, client);
    if (storage) {
      storagePeer = await resolvePeer(tg, client, storage);
    }
  } catch (e) {
    console.warn('[eventos] No se pudo inicializar canal central:', e);
  }

  // 2. Leer mensajes existentes en Eventos::Deportes::tgstorage
  if (storagePeer) {
    try {
      const opts = { limit: MAX_STORAGE_SCAN_MESSAGES };
      for await (const msg of client.iterMessages(storagePeer, opts)) {
        if (!msg) continue;
        const msgDate = Number(msg.date || 0);
        // En storage permitimos mensajes del día o de últimas horas
        if (msgDate < range.startSec && !range.isTest) break;
        if (msgDate > range.endSec) continue;

        const rawText = expandMessageText(msg);
        if (!rawText || !/https?:\/\//i.test(rawText)) continue;

        // ¿Es un mensaje copiado de otra fuente?
        const refMatch = rawText.match(/#tgsrc_([a-zA-Z0-9_\-]+)/i);
        const isCopied = Boolean(refMatch);
        let srcTag = refMatch ? refMatch[1] : null;
        if (srcTag) copiedRefs.add(srcTag);

        // También registrar si fue reenviado directamente
        if (msg.fwdFrom) {
          const fwdPeerId = msg.fwdFrom.channelId || msg.fwdFrom.fromId;
          const fwdMsgId = msg.fwdFrom.channelPost || msg.fwdFrom.savedFromMsgId;
          if (fwdPeerId && fwdMsgId) copiedRefs.add(`${fwdPeerId}_${fwdMsgId}`);
        }

        let sourceName = 'Manual';
        const titleMatch = rawText.match(/^[🏟️🏆📌]\s*([^\r\n]+)/m);
        if (titleMatch) {
          sourceName = titleMatch[1].trim();
        } else if (isCopied) {
          sourceName = 'Eventos (copiado)';
        } else {
          sourceName = 'Manual (tgstorage)';
        }

        const events = parseEventsFromText(rawText);
        for (const ev of events) {
          const fp = eventFingerprint(ev);
          existingFingerprints.add(fp);
          allEvents.push({
            ...ev,
            sourceKey: isCopied ? `storage_copied_${srcTag}` : `storage_manual_${msg.id}`,
            sourceTitle: sourceName,
            isManual: !isCopied,
            messageId: msg.id,
          });
        }
      }
    } catch (err) {
      console.warn('[eventos] Error leyendo canal central de almacenamiento', err);
      errors.push({ name: EVENTS_STORAGE_CHANNEL_TITLE, message: err?.message || String(err) });
    }
  }

  // 3. Escanear fuentes configuradas y copiar mensajes nuevos al canal central
  let idx = 0;
  for (const src of sources) {
    idx++;
    if (src.title === EVENTS_STORAGE_CHANNEL_TITLE || (storage && String(src.id) === String(storage.id))) {
      continue;
    }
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

        const refTag = `${sourceKey(src)}_${msg.id}`;
        // Si ya está copiado en storage, saltar
        if (copiedRefs.has(refTag)) continue;

        const text = expandMessageText(msg);
        if (!text || !/https?:\/\//i.test(text)) continue;

        const events = parseEventsFromText(text);
        if (!events.length) continue;

        // Comprobar si todos los eventos del mensaje ya están en la agenda por huella
        const hasNewEvent = events.some(ev => !existingFingerprints.has(eventFingerprint(ev)));

        // Si tenemos acceso de escritura al canal de almacenamiento central, copiarlo
        if (storagePeer) {
          try {
            const cleanSourceHeader = `🏟️ ${name}`;
            const copyContent = `${cleanSourceHeader}\n\n${text}\n\n#tgsrc_${refTag}`;
            const chunks = chunkText(copyContent, 3900);
            for (const chunk of chunks) {
              await client.sendMessage(storagePeer, {
                message: chunk,
                linkPreview: false,
              });
              await new Promise(r => setTimeout(r, 220));
            }
            copiedRefs.add(refTag);
          } catch (copyErr) {
            console.warn('[eventos] No se pudo copiar mensaje a storage:', copyErr);
          }
        }

        // Agregar los eventos a la lista
        for (const ev of events) {
          existingFingerprints.add(eventFingerprint(ev));
          allEvents.push({
            ...ev,
            sourceKey: sourceKey(src),
            sourceTitle: name,
            messageId: msg.id,
          });
        }
      }
    } catch (err) {
      console.warn('[eventos] Error leyendo fuente', name, err);
      errors.push({ name, message: err?.message || String(err) });
    }
  }

  memoryCache = {
    dayKey: range.key,
    at: Date.now(),
    events: sortEvents(mergeDuplicates(allEvents)),
    errors,
    storageChannel: storage,
  };
  return memoryCache;
}
