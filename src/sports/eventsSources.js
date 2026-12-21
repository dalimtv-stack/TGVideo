// src/sports/eventsSources.js
// Gestión centralizada de fuentes y de la agenda de Eventos en Telegram.
//
// Cómo se cargan los eventos del día (rápido primero, completo después):
//  1. Caché local del día (IndexedDB): se pinta al instante, también tras recargar la app.
//  2. Archivo diario en "Eventos::Deportes::tgstorage" (tgvideo-agenda-AAAA-MM-DD.html, ver
//     agendaFile.js): una sola descarga pequeña con todos los eventos ya reunidos.
//  3. En segundo plano: mensajes manuales del canal, fuentes de Telegram (en paralelo, sin copiar
//     mensajes al canal) y "Fuentes Guía TV" (nombres y horas, ver guideSources.js).
//  4. Si hay algo nuevo se actualiza la pantalla y se REEMPLAZA el archivo del día (un mensaje por día).
// Los mensajes antiguos copiados con etiqueta #tgsrc_ se siguen leyendo, pero ya no se crean más.

import { Api } from 'telegram';
import { createKV } from '../core/kv.js';
import { expandMessageText, parseEventsFromText, isViewableLink, sanitizeEventList } from './eventsParser.js';
import { enrichEventsWithGuide, matchEventTeams } from './telegraphAgenda.js';
import { normalizeEventTitles } from './teamNames.js';
import { getGlobalEventSources, refreshGlobalConfigIfStale, saveGlobalEventSources } from '../settings/global.js';
import { DEFAULT_GUIDES, normalizeGuides, fetchGuideEvents } from './guideSources.js';
import {
  agendaDayId, isAgendaMessage, readAgendaMessage, writeAgendaFile,
  newAgendaPayload, agendaHash, compactStoredEvent, storedEventFingerprint,
} from './agendaFile.js';

// Mensajes con algún enlace: web, acestream:// o un ID AceStream suelto (40 hexadecimales).
// Antes solo se miraba http(s):// y los mensajes con únicamente AceStream se descartaban.
const HAS_LINK_RE = /(?:https?|acestream):\/\/|\b[a-f0-9]{40}\b/i;
const kv = createKV();
export const EVENTS_SOURCES_KEY = 'sports_events_sources_v1';
export const EVENTS_STORAGE_CHANNEL_TITLE = 'Eventos::Deportes::tgstorage';
const STORAGE_CHANNEL_KEY = 'tgvideo_events_storage_channel_v1';
export const EVENTS_GUIDES_KEY = 'sports_events_guides_v1';
const DAY_CACHE_KEY = 'tgvideo_events_day_cache_v1';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_MESSAGES_PER_SOURCE = 600;
// Se lee el canal central hasta el inicio del día (corta por fecha); el límite solo es una red de seguridad.
const MAX_STORAGE_SCAN_MESSAGES = 3000;
// Fuentes de Telegram leídas a la vez y tiempo máximo por fuente.
const SOURCE_CONCURRENCY = 3;
const SOURCE_TIMEOUT_MS = 30000;
// Bloqueo entre pestañas/ventanas del mismo navegador para no escribir el archivo dos veces a la vez.
const SYNC_LOCK_KEY = 'tgvideo_events_sync_lock_v1';
const SYNC_LOCK_TTL_MS = 3 * 60 * 1000;
let inFlightSync = null;
let inFlightManual = false; // v0.9.95: la sincronización en marcha es la completa (pedida por el usuario)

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

const EVENTS_SOURCES_AT_KEY = 'sports_events_sources_updated_at_v1';
export const EVENTS_LINKS_KEY = 'sports_events_links_v1';

/** Normaliza una URL escrita por el usuario (añade https:// si falta). Devuelve '' si no es válida. */
export function normalizeLinkUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    if (/^https?:$/.test(u.protocol) && !u.hostname.includes('.')) return '';
    return u.href;
  } catch (_) {
    return '';
  }
}

/** URLs personalizadas de Eventos: [{ id, title, url, added_at }] sin duplicados. */
export function normalizeLinks(list) {
  const seen = new Set();
  const out = [];
  for (const l of (Array.isArray(list) ? list : [])) {
    const url = normalizeLinkUrl(l?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    let host = url;
    try { host = new URL(url).hostname.replace(/^www\./, '') || url; } catch (_) {}
    out.push({
      id: String(l?.id || `lnk_${Date.now().toString(36)}_${out.length}`),
      title: String(l?.title || '').trim().slice(0, 80) || host,
      url,
      added_at: Number(l?.added_at) || 0,
    });
  }
  return out;
}

async function localLinks() {
  return normalizeLinks(await kv.get(EVENTS_LINKS_KEY).catch(() => null));
}

/** Fuentes Guía TV locales. Si nunca se han configurado, las predeterminadas. */
async function localGuides() {
  const raw = await kv.get(EVENTS_GUIDES_KEY).catch(() => null);
  return Array.isArray(raw) ? normalizeGuides(raw) : normalizeGuides(DEFAULT_GUIDES);
}

function syncInstance() {
  return typeof window !== 'undefined' ? window.sync || null : null;
}

function normalizeSources(list) {
  return (Array.isArray(list) ? list : [])
    .filter(s => s && s.id && s.title !== EVENTS_STORAGE_CHANNEL_TITLE)
    .map(s => ({
      id: String(s.id),
      title: String(s.title || ''),
      accessHash: s.accessHash != null ? String(s.accessHash) : '',
      isChannel: Boolean(s.isChannel),
      isGroup: Boolean(s.isGroup),
      topicId: s.topicId ? Number(s.topicId) : null,
      topicTitle: s.topicTitle ? String(s.topicTitle) : '',
    }));
}

function unionSources(a, b) {
  const map = new Map();
  [...normalizeSources(a), ...normalizeSources(b)].forEach(s => { if (!map.has(sourceKey(s))) map.set(sourceKey(s), s); });
  return [...map.values()];
}

/**
 * Fuentes de Eventos sincronizadas entre dispositivos.
 * Gana la lista más reciente entre la local y la guardada en la configuración global (Telegram).
 * Las listas antiguas solo locales (sin fecha) se fusionan con la remota y se suben una vez.
 */
// ZicoTV (API con partidos y enlaces) se añade una vez a las Fuentes Guía TV ya configuradas.
// Si después se quita a mano, no se vuelve a añadir en este dispositivo.
const ZICO_GUIDE_ADDED_KEY = 'sports_events_guides_zico_added_v1';

async function ensureZicoGuideOnce(sources) {
  if (await kv.get(ZICO_GUIDE_ADDED_KEY).catch(() => null)) return sources;
  await kv.set(ZICO_GUIDE_ADDED_KEY, Date.now()).catch(() => {});
  const raw = await kv.get(EVENTS_GUIDES_KEY).catch(() => null);
  if (!Array.isArray(raw)) return sources; // sin configurar: las predeterminadas ya la incluyen
  const guides = normalizeGuides(raw);
  if (guides.some(g => /zicotv/i.test(g.url))) return sources;
  const zico = DEFAULT_GUIDES.find(g => g.id === 'gd_zicotv');
  if (!zico) return sources;
  try {
    return await saveEventSources(sources, undefined, [...guides, zico]);
  } catch (e) {
    console.warn('[eventos] No se pudo añadir ZicoTV a las Fuentes Guía TV', e);
    return sources;
  }
}

export async function loadEventSources() {
  return ensureZicoGuideOnce(await loadEventSourcesSynced());
}

async function loadEventSourcesSynced() {
  const local = normalizeSources(await kv.get(EVENTS_SOURCES_KEY).catch(() => null));
  const links = await localLinks();
  const localAt = Number(await kv.get(EVENTS_SOURCES_AT_KEY).catch(() => 0)) || 0;
  const sync = syncInstance();
  if (sync) {
    await Promise.race([
      refreshGlobalConfigIfStale(sync).catch(() => null),
      new Promise(r => setTimeout(r, 4000)),
    ]);
  }
  const remote = getGlobalEventSources();
  const remoteAt = Number(remote?.updated_at) || 0;

  // Migración: fuentes locales de antes de la sincronización → fusionar y subir
  if (!localAt && (local.length || links.length)) {
    const merged = unionSources(local, remote?.sources);
    const mergedLinks = normalizeLinks([...links, ...(remote?.links || [])]);
    const guides = Array.isArray(remote?.guides) ? normalizeGuides(remote.guides) : await localGuides();
    const at = Date.now();
    await kv.set(EVENTS_SOURCES_KEY, merged).catch(() => {});
    await kv.set(EVENTS_LINKS_KEY, mergedLinks).catch(() => {});
    await kv.set(EVENTS_GUIDES_KEY, guides).catch(() => {});
    await kv.set(EVENTS_SOURCES_AT_KEY, at).catch(() => {});
    if (sync) saveGlobalEventSources(sync, merged, at, mergedLinks, guides).catch(e => console.warn('[eventos] No se pudieron subir las fuentes', e));
    return merged;
  }
  if (remote && remoteAt > localAt) {
    const list = normalizeSources(remote.sources);
    await kv.set(EVENTS_SOURCES_KEY, list).catch(() => {});
    // Versiones antiguas no guardaban "links": en ese caso se conservan las locales
    if (Array.isArray(remote.links)) await kv.set(EVENTS_LINKS_KEY, normalizeLinks(remote.links)).catch(() => {});
    if (Array.isArray(remote.guides)) await kv.set(EVENTS_GUIDES_KEY, normalizeGuides(remote.guides)).catch(() => {});
    await kv.set(EVENTS_SOURCES_AT_KEY, remoteAt).catch(() => {});
    if (JSON.stringify(list) !== JSON.stringify(local)) invalidateEventsCache();
    return list;
  }
  // Lo local es más nuevo que la nube (p. ej. se guardó sin conexión): subirlo
  if (sync && localAt > remoteAt) {
    saveGlobalEventSources(sync, local, localAt, links, await localGuides()).catch(e => console.warn('[eventos] No se pudieron subir las fuentes', e));
  }
  return local;
}

/**
 * Guarda las fuentes de Telegram y, si se indican, las URLs personalizadas y las Fuentes Guía TV.
 * Comparten marca de tiempo y viajan juntas a la configuración global.
 */
export async function saveEventSources(list, links, guides) {
  const clean = normalizeSources(list);
  const cleanLinks = Array.isArray(links) ? normalizeLinks(links) : await localLinks();
  const cleanGuides = Array.isArray(guides) ? normalizeGuides(guides) : await localGuides();
  const at = Date.now();
  await kv.set(EVENTS_SOURCES_KEY, clean);
  await kv.set(EVENTS_LINKS_KEY, cleanLinks);
  await kv.set(EVENTS_GUIDES_KEY, cleanGuides);
  await kv.set(EVENTS_SOURCES_AT_KEY, at);
  invalidateEventsCache();
  const sync = syncInstance();
  if (sync) {
    try {
      await saveGlobalEventSources(sync, clean, at, cleanLinks, cleanGuides);
    } catch (e) {
      console.warn('[eventos] Fuentes guardadas en este dispositivo; falló la subida a Telegram', e);
    }
  }
  return clean;
}

/** URLs personalizadas sincronizadas (primero actualiza desde la nube si hace falta). */
export async function loadEventLinks() {
  await loadEventSources().catch(() => null);
  return localLinks();
}

/** Guarda solo las URLs personalizadas, conservando las fuentes de Telegram. */
export async function saveEventLinks(links) {
  const sources = normalizeSources(await kv.get(EVENTS_SOURCES_KEY).catch(() => null));
  await saveEventSources(sources, links);
  return localLinks();
}

/** Fuentes Guía TV sincronizadas (primero actualiza desde la nube si hace falta). */
export async function loadEventGuides() {
  await loadEventSources().catch(() => null);
  return localGuides();
}

/** Guarda solo las Fuentes Guía TV, conservando el resto. */
export async function saveEventGuides(guides) {
  const sources = normalizeSources(await kv.get(EVENTS_SOURCES_KEY).catch(() => null));
  await saveEventSources(sources, undefined, guides);
  return localGuides();
}

/**
 * Marca la agenda como desactualizada (se refrescará en cuanto se abra), pero la conserva para
 * seguir pintándola al instante. Con hard=true se borra del todo (p. ej. al vaciar el canal).
 */
export function invalidateEventsCache({ hard = false } = {}) {
  if (hard || !memoryCache.dayKey) {
    memoryCache = { dayKey: '', at: 0, events: [], errors: [], storageChannel: null };
    kv.set(DAY_CACHE_KEY, null).catch(() => {});
    return;
  }
  memoryCache = { ...memoryCache, at: 0 };
  kv.get(DAY_CACHE_KEY).then(saved => {
    if (saved && typeof saved === 'object') return kv.set(DAY_CACHE_KEY, { ...saved, at: 0 });
    return null;
  }).catch(() => {});
}

export function getCachedEvents() {
  if (memoryCache.dayKey !== todayKey()) return null;
  return memoryCache;
}

/**
 * Agenda del día guardada en este dispositivo (sobrevive a recargas). La deja en memoria para que
 * getCachedEvents() la devuelva al instante. `at` conserva su hora: si es vieja se refrescará.
 */
export async function loadPersistedEvents() {
  const mem = getCachedEvents();
  if (mem) return mem;
  const saved = await kv.get(DAY_CACHE_KEY).catch(() => null);
  if (!saved || saved.dayKey !== todayKey() || !Array.isArray(saved.events)) return null;
  if (getCachedEvents()) return getCachedEvents();
  memoryCache = { dayKey: saved.dayKey, at: Number(saved.at) || 0, events: normalizeEventTitles(sanitizeEventList(saved.events)), errors: saved.errors || [], storageChannel: null, persisted: true };
  return memoryCache;
}

// Se carga al importar el módulo para que las pantallas la tengan ya al pintarse
const persistedReady = loadPersistedEvents().catch(() => null);

async function persistEvents(data) {
  await kv.set(DAY_CACHE_KEY, { dayKey: data.dayKey, at: data.at, events: data.events, errors: data.errors || [] }).catch(() => {});
}

/** ¿La agenda en memoria es reciente? (las pantallas la usan para decidir si refrescan) */
export function isEventsCacheFresh(data = getCachedEvents()) {
  return Boolean(data && Date.now() - data.at < CACHE_TTL_MS);
}

const DIALOG_SCAN_TIMEOUT_MS = 25000;

let cachedStorageEntity = null;

function wait(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}: tiempo de espera agotado`)), ms); }),
  ]);
}

function cleanHash(h) {
  const s = h != null ? String(h) : '';
  return s && s !== 'undefined' && s !== 'null' ? s : '0';
}

async function resolvePeer(tg, client, src) {
  if (!src) throw new Error('Fuente no especificada');
  if (src.entity) {
    try { return await client.getInputEntity(src.entity); } catch (_) {}
  }
  const rawId = String(src.id).split('_top_')[0];
  const cleanId = rawId.replace(/^-100/, '').replace(/^-/, '');
  const hash = cleanHash(src.accessHash || src.hash);
  if (hash !== '0' && tg?.peerOf) {
    try {
      const p = tg.peerOf({ id: cleanId, accessHash: hash, isGroup: src.isGroup });
      if (p) return p;
    } catch (_) {}
  }
  // IDs numéricos: GramJS solo los resuelve desde su caché de entidades si se pasan como número
  // (como texto los interpreta como teléfono/usuario y falla).
  for (const candidate of [`-100${cleanId}`, rawId, cleanId]) {
    const n = Number(candidate);
    if (!Number.isFinite(n) || !Number.isSafeInteger(n)) continue;
    try { return await client.getInputEntity(n); } catch (_) {}
  }
  if (tg?.peerOf) return tg.peerOf({ id: cleanId, accessHash: hash, isGroup: src.isGroup });
  throw new Error('No se pudo resolver la entidad en Telegram');
}

function storageFromEntity(entity, fallbackTitle) {
  return {
    id: String(entity.id),
    hash: cleanHash(entity.accessHash),
    title: entity.title || fallbackTitle || EVENTS_STORAGE_CHANNEL_TITLE,
    isChannel: entity.className === 'Channel',
    isGroup: entity.className === 'Chat' || Boolean(entity.megagroup),
  };
}

async function rememberStorage(entity) {
  cachedStorageEntity = entity;
  cachedStorageChannel = storageFromEntity(entity);
  await kv.set(STORAGE_CHANNEL_KEY, cachedStorageChannel).catch(() => {});
  return cachedStorageChannel;
}

/**
 * ¿Sirve este chat como canal de eventos? Debe llamarse igual, seguir siendo miembro
 * (si has salido de él, Telegram lo sigue devolviendo pero con left=true) y poder publicar.
 */
function isUsableStorage(entity) {
  if (!entity || (entity.className !== 'Channel' && entity.className !== 'Chat')) return false;
  if (entity.title !== EVENTS_STORAGE_CHANNEL_TITLE) return false;
  if (entity.left || entity.deactivated || entity.kicked || entity.migratedTo) return false;
  if (entity.className === 'Channel' && entity.broadcast && !entity.creator && !entity.adminRights?.postMessages) return false;
  return true;
}

/** Comprueba que el canal guardado sigue existiendo, eres miembro y puedes publicar. */
async function validateStoredChannel(tg, client, stored) {
  try {
    const peer = await resolvePeer(tg, client, stored);
    const entity = await withTimeout(client.getEntity(peer), 8000, 'Comprobando canal de eventos');
    if (isUsableStorage(entity)) return entity;
    console.warn('[eventos] El canal de eventos guardado no se puede usar (has salido de él o no puedes publicar); se buscará otro.');
  } catch (e) {
    console.warn('[eventos] El canal de eventos guardado ya no es válido, se buscará de nuevo:', e?.message || e);
  }
  return null;
}

/** Recorre TODOS los diálogos (principales y archivados) buscando el canal por título. */
async function scanDialogsForStorage(client) {
  let scannedOk = false;
  let found = null;
  for (const archived of [false, true]) {
    try {
      const dialogs = await withTimeout(
        client.getDialogs(archived ? { archived: true } : {}),
        DIALOG_SCAN_TIMEOUT_MS,
        archived ? 'Diálogos archivados' : 'Diálogos',
      );
      scannedOk = true;
      for (const d of (dialogs || [])) {
        const entity = d?.entity;
        if (!isUsableStorage(entity)) continue;
        // Si hay varios, se queda con el más antiguo (el original, con los eventos manuales)
        if (!found || Number(entity.date || 0) < Number(found.date || 0)) found = entity;
      }
      if (found) return { found, scannedOk };
    } catch (e) {
      console.warn('[eventos] Error recorriendo diálogos', archived ? '(archivados)' : '', e?.message || e);
    }
  }
  return { found, scannedOk };
}

/**
 * Busca o crea el canal propio "Eventos::Deportes::tgstorage" para almacenamiento unificado.
 * Solo crea un canal nuevo si se ha podido recorrer la lista completa de chats y no existe,
 * para no acabar con canales duplicados cuando Telegram responde lento.
 */
export async function findOrCreateEventsStorageChannel(tg, client) {
  if (cachedStorageChannel?.id && cachedStorageEntity) return cachedStorageChannel;
  if (!client) return cachedStorageChannel;

  const stored = cachedStorageChannel || await kv.get(STORAGE_CHANNEL_KEY).catch(() => null);
  if (stored?.id) {
    const entity = await validateStoredChannel(tg, client, stored);
    if (entity) return rememberStorage(entity);
    cachedStorageChannel = null;
    cachedStorageEntity = null;
    await kv.set(STORAGE_CHANNEL_KEY, null).catch(() => {});
  }

  const { found, scannedOk } = await scanDialogsForStorage(client);
  if (found) return rememberStorage(found);

  if (!scannedOk) {
    throw new Error(`No se pudo comprobar si existe ${EVENTS_STORAGE_CHANNEL_TITLE} (Telegram no respondió). Pulsa ↻ para reintentar.`);
  }

  const res = await client.invoke(
    new Api.channels.CreateChannel({
      title: EVENTS_STORAGE_CHANNEL_TITLE,
      about: 'Canal de almacenamiento centralizado de eventos deportivos de TGVideo (no eliminar)',
      broadcast: true,
      megagroup: false,
    })
  );
  const chat = res?.chats?.[0];
  if (!chat) throw new Error(`No se pudo crear el canal ${EVENTS_STORAGE_CHANNEL_TITLE}`);
  return rememberStorage(chat);
}

function floodSeconds(err) {
  const txt = `${err?.errorMessage || ''} ${err?.message || ''}`;
  const secs = Number(err?.seconds || (txt.match(/FLOOD_WAIT_?(\d+)/i) || [])[1] || 0);
  if (secs) return secs;
  return /FLOOD|SLOWMODE/i.test(txt) ? 30 : 0;
}

async function sendWithFloodRetry(client, peer, payload, { maxWaitSec = 60 } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await client.sendMessage(peer, payload);
    } catch (err) {
      const secs = floodSeconds(err);
      if (secs && secs <= maxWaitSec && attempt < 1) { await wait((secs + 1) * 1000); continue; }
      throw err;
    }
  }
  return null;
}

function acquireSyncLock() {
  try {
    const now = Date.now();
    const raw = localStorage.getItem(SYNC_LOCK_KEY);
    if (raw && now - Number(raw) < SYNC_LOCK_TTL_MS) return false;
    localStorage.setItem(SYNC_LOCK_KEY, String(now));
  } catch (_) {}
  return true;
}

function releaseSyncLock() {
  try { localStorage.removeItem(SYNC_LOCK_KEY); } catch (_) {}
}

function sortEvents(list) {
  return list.sort((a, b) => {
    const minA = a.minutes != null && !isNaN(a.minutes) ? a.minutes : 9999;
    const minB = b.minutes != null && !isNaN(b.minutes) ? b.minutes : 9999;
    return (minA - minB) || (a.time || '').localeCompare(b.time || '') || a.title.localeCompare(b.title, 'es');
  });
}

// Textos de cabecera de página que algunas webs dejan como «competición» («17 eventos · Página 1/1 · Europe/Madrid»)
const JUNK_COMPETITION_RE = /\b\d+\s+eventos?\b|\bp[áa]gina\s*\d+\s*\/\s*\d+|\b(?:Europe|America|Africa|Asia|Atlantic|Pacific|Australia)\/[A-Z]/i;
export function isJunkCompetition(text) {
  return JUNK_COMPETITION_RE.test(String(text || ''));
}

/** Combina eventos repetidos (misma hora y título) uniendo sus enlaces. */
function mergeDuplicates(events) {
  const merged = [];

  for (const ev of events) {
    let existing = null;

    // 1. Buscar coincidencia por equipos enfrentados o por título normalizado
    for (const prev of merged) {
      if (matchEventTeams(ev.title, prev.title)) {
        // Si ambos tienen hora explícita y difieren en más de 60 minutos, son partidos distintos
        if (ev.time && prev.time && Math.abs(ev.minutes - prev.minutes) > 60) {
          continue;
        }
        existing = prev;
        break;
      }

      const normEv = ev.title.toLowerCase().replace(/[^a-z0-9áéíóúñü]+/gi, '');
      const normPrev = prev.title.toLowerCase().replace(/[^a-z0-9áéíóúñü]+/gi, '');
      if (normEv && normEv === normPrev) {
        if (!ev.time || !prev.time || ev.time === prev.time) {
          existing = prev;
          break;
        }
      }
    }

    if (existing) {
      existing.links = [...new Set([...existing.links, ...ev.links])];
      // Si uno de los canales no tenía hora y el otro sí la aporta, se asigna
      if (!existing.time && ev.time) {
        existing.time = ev.time;
        existing.minutes = ev.minutes;
      }
      if ((!existing.competition || isJunkCompetition(existing.competition)) && ev.competition && !isJunkCompetition(ev.competition)) {
        existing.competition = ev.competition;
      }
      if (ev.sourceTitle && !existing.sources.includes(ev.sourceTitle)) {
        existing.sources.push(ev.sourceTitle);
      }
      if (ev.isManual) existing.isManual = true;
    } else {
      merged.push({
        ...ev,
        sources: [ev.sourceTitle || 'Eventos'],
      });
    }
  }

  return merged;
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

  const peer = cachedStorageEntity ? await client.getInputEntity(cachedStorageEntity) : await resolvePeer(tg, client, storage);
  const sent = await sendWithFloodRetry(client, peer, {
    message: clean,
    linkPreview: false,
  });

  invalidateEventsCache();
  return sent;
}


async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function cloneEvents(list) {
  return list.map(ev => ({ ...ev, links: [...(ev.links || [])] }));
}

function buildDisplay(raw) {
  // Sin enlaces de Telegram (t.me/…): no son opciones de visualización. Si un evento se queda sin
  // ningún enlace, no se muestra.
  // Nombres de equipos normalizados también en lo leído del archivo del día y de las guías
  // Títulos guardados con versiones anteriores del parser ("(iOS compatible)", "Equipo A - Equipo B ->")
  // se limpian; si no queda nombre, el evento se descarta (se volverá a leer de su fuente).
  const clean = normalizeEventTitles(sanitizeEventList(cloneEvents(raw)))
    .map(ev => ({ ...ev, competition: isJunkCompetition(ev.competition) ? '' : ev.competition, links: ev.links.filter(isViewableLink) }))
    .filter(ev => ev.links.length);
  return sortEvents(mergeDuplicates(clean));
}

function normGuideTitle(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
}

/** Entradas de la guía con enlaces que no han completado ningún evento de los canales. */
function guideEventsWithLinks(guideEvents, usedGuides, events) {
  const out = [];
  for (const g of guideEvents || []) {
    if (usedGuides.has(g)) continue;
    const links = (g.links || []).filter(isViewableLink);
    if (!links.length) continue;
    // Mismo título (pruebas sin "vs": F1, pádel…) y hora parecida que un evento ya existente
    const n = normGuideTitle(g.title);
    const dup = events.some(ev => n && normGuideTitle(ev.title) === n
      && (ev.minutes == null || g.minutes == null || Math.abs(ev.minutes - g.minutes) <= 60));
    if (dup) continue;
    out.push({
      time: g.time || '',
      minutes: g.minutes ?? null,
      title: g.title,
      competition: g.competition || '',
      sport: g.sport || '',
      links,
      sourceKey: `guide_${normGuideTitle(g.guideSource || 'guia')}`,
      sourceTitle: g.guideSource || 'Guía',
      ...(g.linkNames ? { linkNames: g.linkNames } : {}),
      fromGuide: true,
    });
  }
  return out;
}

/**
 * Eventos del día. Devuelve la caché si es reciente; si no, sincroniza.
 * onPartial(data): se llama en cuanto se ha leído el archivo del día (antes de las fuentes).
 *
 * v0.9.95 — manual: si en "Eventos::Deportes::tgstorage" ya está el archivo de agenda de hoy, las
 * actualizaciones automáticas (abrir Deportes, contador de la Home, caducidad de la caché…) SOLO
 * leen ese archivo y los mensajes manuales del canal: no vuelven a leer las fuentes de Telegram ni
 * las guías de TV. La agenda entera se rehace únicamente cuando el usuario lo pide (↻ o al guardar
 * fuentes), con manual: true. Si aún no hay archivo de hoy, se hace la sincronización completa
 * (que lo crea).
 */
export async function fetchTodayEvents(tg, { force = false, manual = false, onProgress, onPartial } = {}) {
  await persistedReady;
  const cached = getCachedEvents();
  if (!force && !manual && isEventsCacheFresh(cached)) return cached;
  // Una sola sincronización a la vez: si ya hay una en marcha (↻ pulsado varias veces,
  // volver del reproductor…) se espera a esa en lugar de lanzar otra. Si la que hay es solo de
  // lectura del archivo y el usuario pide la completa, se lanza la completa al terminar.
  if (inFlightSync) {
    if (!manual || inFlightManual) return inFlightSync;
    await inFlightSync.catch(() => {});
    if (inFlightSync) return inFlightSync;
  }
  inFlightManual = manual;
  inFlightSync = runSync(tg, { manual, onProgress, onPartial })
    .finally(() => { inFlightSync = null; inFlightManual = false; });
  return inFlightSync;
}

/** Lee el canal central de hoy: archivos de agenda, eventos manuales y copias antiguas (#tgsrc_). */
async function readStorageChannel(client, storagePeer, range, dayId) {
  const agendaMsgs = [];
  const channelEvents = [];
  for await (const msg of client.iterMessages(storagePeer, { limit: MAX_STORAGE_SCAN_MESSAGES })) {
    if (!msg) continue;
    const msgDate = Number(msg.date || 0);
    if (msgDate < range.startSec) break;
    if (msgDate > range.endSec) continue;
    if (isAgendaMessage(msg, dayId)) { agendaMsgs.push(msg); continue; }

    const rawText = expandMessageText(msg);
    if (!rawText || !HAS_LINK_RE.test(rawText)) continue;
    const refMatch = rawText.match(/#tgsrc_([a-zA-Z0-9_\-]+)/i);
    const srcTag = refMatch ? refMatch[1].replace(/_p\d+$/, '') : null;
    const header = rawText.match(/^🏟️?\s*([^\r\n]+)/m);
    const sourceName = srcTag ? (header ? header[1].trim() : 'Eventos (copiado)') : 'Manual (tgstorage)';
    for (const ev of parseEventsFromText(rawText.replace(/#tgsrc_[a-zA-Z0-9_\-]+/gi, ''))) {
      channelEvents.push({
        ...ev,
        sourceKey: srcTag ? `storage_copied_${srcTag}` : `storage_manual_${msg.id}`,
        sourceTitle: sourceName,
        isManual: !srcTag,
        messageId: msg.id,
      });
    }
  }
  return { agendaMsgs, channelEvents };
}

/** Archivo(s) del día: el más reciente manda; si hubiera varios se unen sus eventos. */
async function readAgendaFiles(client, agendaMsgs) {
  const sorted = [...agendaMsgs].sort((a, b) => Number(b.editDate || b.date || 0) - Number(a.editDate || a.date || 0));
  let main = null;
  const seen = new Set();
  const events = [];
  for (const msg of sorted) {
    try {
      const data = await readAgendaMessage(client, msg);
      if (!data) continue;
      if (!main) main = data;
      for (const ev of data.events) {
        const fp = storedEventFingerprint(ev);
        if (!seen.has(fp)) { seen.add(fp); events.push(ev); }
      }
    } catch (e) {
      console.warn('[eventos] No se pudo leer el archivo de agenda', msg.id, e?.message || e);
    }
  }
  return { main, events, extraIds: sorted.filter(m => m.id !== main?.messageId).map(m => m.id) };
}

/** Lee una fuente de Telegram (sin copiar nada al canal). */
async function readSource(tg, client, src, range) {
  const name = src.topicTitle ? `${src.title} · ${src.topicTitle}` : src.title;
  const peer = await resolvePeer(tg, client, src);
  const opts = { limit: MAX_MESSAGES_PER_SOURCE };
  if (src.topicId) opts.replyTo = src.topicId;
  const events = [];
  for await (const msg of client.iterMessages(peer, opts)) {
    if (!msg) continue;
    const msgDate = Number(msg.date || 0);
    if (msgDate < range.startSec) break;
    if (msgDate > range.endSec) continue;
    const text = expandMessageText(msg);
    if (!text || !HAS_LINK_RE.test(text)) continue;
    for (const ev of parseEventsFromText(text)) {
      events.push({ ...ev, sourceKey: sourceKey(src), sourceTitle: name, messageId: msg.id });
    }
  }
  return events;
}

async function runSync(tg, { manual = false, onProgress, onPartial } = {}) {
  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');
  const sources = await loadEventSources();
  const guides = await localGuides();
  const range = getEffectiveDateRange();
  const dayId = agendaDayId(range);
  const errors = [];
  const total = sources.length + 1;

  // Guías de TV: en la sincronización pedida por el usuario se leen en paralelo desde el principio
  // (no bloquean la lectura del canal); en las automáticas solo si al final hace falta (sin archivo de hoy)
  const startGuides = () => fetchGuideEvents(guides, range).catch(e => ({ events: [], errors: [{ name: 'Guía TV', message: e?.message || String(e) }] }));
  let guidePromise = manual ? startGuides() : null;

  onProgress?.({ index: 0, total, name: EVENTS_STORAGE_CHANNEL_TITLE });

  // 1. Canal central: archivo del día + mensajes manuales
  let storage = null;
  let storagePeer = null;
  let agenda = { main: null, events: [], extraIds: [] };
  let channelEvents = [];
  try {
    storage = await findOrCreateEventsStorageChannel(tg, client);
    if (storage) storagePeer = cachedStorageEntity ? await client.getInputEntity(cachedStorageEntity) : await resolvePeer(tg, client, storage);
  } catch (e) {
    console.warn('[eventos] No se pudo inicializar canal central:', e);
    errors.push({ name: EVENTS_STORAGE_CHANNEL_TITLE, message: e?.message || String(e) });
  }
  if (storagePeer) {
    try {
      const read = await readStorageChannel(client, storagePeer, range, dayId);
      channelEvents = read.channelEvents;
      agenda = await readAgendaFiles(client, read.agendaMsgs);
    } catch (err) {
      console.warn('[eventos] Error leyendo canal central de almacenamiento', err);
      errors.push({ name: EVENTS_STORAGE_CHANNEL_TITLE, message: err?.message || String(err) });
    }
  }
  // v0.9.95: ya hay archivo de hoy y nadie ha pedido actualizar → se usa tal cual (sin fuentes ni guías)
  if (!manual && agenda.main) {
    // Desde v0.9.95 los eventos que solo trae la guía de TV (enlaces de Telegra.ph) van dentro del
    // archivo. Si el archivo es anterior y no los tiene, se usan los de la última sincronización
    // completa de hoy en este equipo hasta que se pulse ↻.
    const fileHasGuide = agenda.events.some(ev => ev.fromGuide);
    const keptGuide = fileHasGuide ? [] : (getCachedEvents()?.events || []).filter(ev => ev.fromGuide);
    const display = buildDisplay([...agenda.events, ...channelEvents, ...keptGuide]);
    memoryCache = { dayKey: range.key, at: Date.now(), events: display, errors, storageChannel: storage, fromAgendaFile: true };
    await persistEvents(memoryCache);
    console.info(`[eventos] Agenda de hoy leída del archivo de ${EVENTS_STORAGE_CHANNEL_TITLE} (${display.length} eventos); las fuentes solo se releen al pulsar ↻.`);
    return memoryCache;
  }
  onPartial?.({ dayKey: range.key, at: Date.now(), events: buildDisplay([...agenda.events, ...channelEvents]), errors: [...errors], partial: true });
  guidePromise ||= startGuides();

  // 2. Fuentes de Telegram, varias a la vez
  const ownId = storage ? String(storage.id).replace(/^-100/, '') : null;
  const readKeys = new Set();
  const freshEvents = [];
  let done = 0;
  await mapLimit(sources, SOURCE_CONCURRENCY, async (src) => {
    if (ownId && String(src.id).replace(/^-100/, '') === ownId) return;
    const name = src.topicTitle ? `${src.title} · ${src.topicTitle}` : src.title;
    try {
      const events = await withTimeout(readSource(tg, client, src, range), SOURCE_TIMEOUT_MS, name);
      freshEvents.push(...events);
      readKeys.add(sourceKey(src));
    } catch (err) {
      console.warn('[eventos] Error leyendo fuente', name, err);
      errors.push({ name, message: err?.message || String(err) });
    } finally {
      onProgress?.({ index: ++done, total, name });
    }
  });

  // 3. Lo del archivo que no se ha podido releer ahora (fuente caída o no configurada aquí) se conserva
  // (limpiando títulos antiguos para que el archivo del día se reescriba ya corregido
  // y con los nombres de equipos corregidos, para que casen con la guía y se guarden ya bien)
  // 4. Guías de TV: completan hora, competición y deporte
  const guide = await guidePromise;
  errors.push(...guide.errors);
  // v0.9.95: los eventos «solo de guía» guardados en el archivo se rehacen con la guía recién leída; si
  // la guía no ha devuelto nada (caída), se conservan los del archivo
  const guideRead = guide.events.length > 0;
  const keptFromFile = normalizeEventTitles(sanitizeEventList(agenda.events.filter(ev =>
    ev.fromGuide ? !guideRead : !readKeys.has(ev.sourceKey))));
  const keptGuideEvents = keptFromFile.filter(ev => ev.fromGuide);
  const stored = [...keptFromFile.filter(ev => !ev.fromGuide), ...freshEvents];
  const usedGuides = new Set();
  enrichEventsWithGuide(stored, guide.events, usedGuides);
  enrichEventsWithGuide(channelEvents, guide.events, usedGuides);
  // Eventos de la guía con enlaces propios (Telegra.ph trae AceStream) que no casan con ningún mensaje
  // de los canales: se muestran y, desde v0.9.95, se guardan en el archivo del día con el resto.
  const guideOnly = guideRead ? guideEventsWithLinks(guide.events, usedGuides, [...stored, ...channelEvents]) : keptGuideEvents;
  if (guideRead) for (const ev of guideOnly) readKeys.add(ev.sourceKey); // al unir con otro equipo, no duplicar

  const storedCompact = [...stored, ...guideOnly].map(compactStoredEvent);
  const display = buildDisplay([...storedCompact, ...channelEvents]);
  memoryCache = { dayKey: range.key, at: Date.now(), events: display, errors, storageChannel: storage, guideCount: guide.events.length };
  await persistEvents(memoryCache);

  // 5. Archivo del día: solo se reescribe si ha cambiado (en segundo plano)
  if (storagePeer && agendaHash(storedCompact) !== agenda.main?.hash) {
    saveAgenda(client, storagePeer, { range, dayId, agenda, storedCompact, display, readKeys })
      .catch(e => console.warn('[eventos] No se pudo guardar el archivo de agenda:', e?.errorMessage || e?.message || e));
  }
  return memoryCache;
}

async function saveAgenda(client, peer, { range, dayId, agenda, storedCompact, display, readKeys }) {
  if (!acquireSyncLock()) return; // otra pestaña de este navegador ya está escribiendo
  try {
    let events = storedCompact;
    let messageId = agenda.main?.messageId || null;
    // Otro dispositivo pudo actualizarlo mientras se leían las fuentes: se vuelve a leer y se une
    if (messageId) {
      const [fresh] = await client.getMessages(peer, { ids: [messageId] }).catch(() => []);
      if (!fresh) messageId = null;
      else if (Number(fresh.editDate || fresh.date || 0) !== agenda.main.editDate) {
        const latest = await readAgendaMessage(client, fresh).catch(() => null);
        if (latest) {
          const seen = new Set(events.map(storedEventFingerprint));
          const extra = latest.events.filter(ev => !readKeys.has(ev.sourceKey) && !seen.has(storedEventFingerprint(ev)));
          events = [...events, ...extra];
        }
      }
    }
    const dayLabel = range.isTest
      ? `${range.from} – ${range.to}`
      : new Date(range.startSec * 1000).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const payload = newAgendaPayload(dayId, dayLabel, events);
    const newId = await writeAgendaFile(client, peer, { messageId, payload, display });
    // Si había más de un archivo del mismo día (dos dispositivos a la vez), se quitan los sobrantes
    const extras = agenda.extraIds.filter(id => id !== newId);
    if (messageId && newId !== messageId) extras.push(messageId);
    if (extras.length) await client.deleteMessages(peer, extras, { revoke: true }).catch(() => {});
  } finally {
    releaseSyncLock();
  }
}

/**
 * Borra TODOS los mensajes del canal Eventos::Deportes::tgstorage (archivos de agenda, copias
 * antiguas y eventos manuales) y la agenda guardada en este dispositivo. Pensado para limpiar duplicados y hacer pruebas.
 * Borra en lotes de 100 con pausa y respeta los FLOOD_WAIT de Telegram.
 * @returns {Promise<{deleted: number, total: number}>}
 */
export async function clearEventsStorageChannel(tg, { onProgress } = {}) {
  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');
  if (inFlightSync) { try { await inFlightSync; } catch (_) {} }

  const storage = await findOrCreateEventsStorageChannel(tg, client);
  if (!storage) throw new Error(`No se pudo acceder al canal ${EVENTS_STORAGE_CHANNEL_TITLE}`);
  const peer = cachedStorageEntity ? await client.getInputEntity(cachedStorageEntity) : await resolvePeer(tg, client, storage);

  onProgress?.({ phase: 'scan', deleted: 0, total: 0 });
  const ids = [];
  for await (const msg of client.iterMessages(peer, { limit: 100000 })) {
    if (!msg?.id) continue;
    // El mensaje de servicio de creación del canal no se puede borrar
    if (msg.className === 'MessageService' && msg.action?.className === 'MessageActionChannelCreate') continue;
    ids.push(msg.id);
    if (ids.length % 200 === 0) onProgress?.({ phase: 'scan', deleted: 0, total: ids.length });
  }

  let deleted = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await client.deleteMessages(peer, batch, { revoke: true });
        break;
      } catch (err) {
        const secs = floodSeconds(err);
        if (secs && attempt < 3) {
          onProgress?.({ phase: 'flood', deleted, total: ids.length, wait: secs });
          await wait((secs + 1) * 1000);
          continue;
        }
        throw err;
      }
    }
    deleted += batch.length;
    onProgress?.({ phase: 'delete', deleted, total: ids.length });
    await wait(1000);
  }

  await kv.set('tgvideo_events_copied_refs_v1', null).catch(() => {});
  invalidateEventsCache({ hard: true });
  return { deleted, total: ids.length };
}
