// src/sports/eventsSources.js
// Gestión centralizada de fuentes y almacenamiento de Eventos en Telegram.
// Sincroniza los mensajes de las fuentes configuradas hacia el canal único
// "Eventos::Deportes::tgstorage" evitando duplicados y leyendo también cualquier
// evento añadido manualmente a dicho canal.

import { Api } from 'telegram';
import { createKV } from '../core/kv.js';
import { expandMessageText, parseEventsFromText } from './eventsParser.js';
import { fetchDailyTelegraphAgenda, enrichEventsWithGuide, matchEventTeams } from './telegraphAgenda.js';
import { getGlobalEventSources, refreshGlobalConfigIfStale, saveGlobalEventSources } from '../settings/global.js';

const kv = createKV();
export const EVENTS_SOURCES_KEY = 'sports_events_sources_v1';
export const EVENTS_STORAGE_CHANNEL_TITLE = 'Eventos::Deportes::tgstorage';
const STORAGE_CHANNEL_KEY = 'tgvideo_events_storage_channel_v1';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_MESSAGES_PER_SOURCE = 600;
// Se lee el canal central hasta el inicio del día (corta por fecha); el límite solo es una red de seguridad.
const MAX_STORAGE_SCAN_MESSAGES = 3000;
// Anti-flood: máximo de copias por sincronización y pausa entre envíos.
const MAX_COPIES_PER_SYNC = 15;
const COPY_PAUSE_MS = 1500;
// Bloqueo entre pestañas/ventanas del mismo navegador para no sincronizar dos veces a la vez.
const SYNC_LOCK_KEY = 'tgvideo_events_sync_lock_v1';
const SYNC_LOCK_TTL_MS = 3 * 60 * 1000;
let inFlightSync = null;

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
export async function loadEventSources() {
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
    const at = Date.now();
    await kv.set(EVENTS_SOURCES_KEY, merged).catch(() => {});
    await kv.set(EVENTS_LINKS_KEY, mergedLinks).catch(() => {});
    await kv.set(EVENTS_SOURCES_AT_KEY, at).catch(() => {});
    if (sync) saveGlobalEventSources(sync, merged, at, mergedLinks).catch(e => console.warn('[eventos] No se pudieron subir las fuentes', e));
    return merged;
  }
  if (remote && remoteAt > localAt) {
    const list = normalizeSources(remote.sources);
    await kv.set(EVENTS_SOURCES_KEY, list).catch(() => {});
    // Versiones antiguas no guardaban "links": en ese caso se conservan las locales
    if (Array.isArray(remote.links)) await kv.set(EVENTS_LINKS_KEY, normalizeLinks(remote.links)).catch(() => {});
    await kv.set(EVENTS_SOURCES_AT_KEY, remoteAt).catch(() => {});
    if (JSON.stringify(list) !== JSON.stringify(local)) invalidateEventsCache();
    return list;
  }
  // Lo local es más nuevo que la nube (p. ej. se guardó sin conexión): subirlo
  if (sync && localAt > remoteAt) {
    saveGlobalEventSources(sync, local, localAt, links).catch(e => console.warn('[eventos] No se pudieron subir las fuentes', e));
  }
  return local;
}

/**
 * Guarda las fuentes de Telegram y, si se indican, las URLs personalizadas.
 * Ambas comparten marca de tiempo y viajan juntas a la configuración global.
 */
export async function saveEventSources(list, links) {
  const clean = normalizeSources(list);
  const cleanLinks = Array.isArray(links) ? normalizeLinks(links) : await localLinks();
  const at = Date.now();
  await kv.set(EVENTS_SOURCES_KEY, clean);
  await kv.set(EVENTS_LINKS_KEY, cleanLinks);
  await kv.set(EVENTS_SOURCES_AT_KEY, at);
  invalidateEventsCache();
  const sync = syncInstance();
  if (sync) {
    try {
      await saveGlobalEventSources(sync, clean, at, cleanLinks);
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

export function invalidateEventsCache() {
  memoryCache = { dayKey: '', at: 0, events: [], errors: [], storageChannel: null };
}

export function getCachedEvents() {
  if (memoryCache.dayKey !== todayKey()) return null;
  return memoryCache;
}

const COPIED_REFS_KEY = 'tgvideo_events_copied_refs_v1';
const COPIED_REFS_KEEP_DAYS = 3;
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

/** Registro local de mensajes ya copiados (segunda barrera contra duplicados). */
async function loadCopiedRefs() {
  const data = await kv.get(COPIED_REFS_KEY).catch(() => null);
  const minAt = Date.now() - COPIED_REFS_KEEP_DAYS * 86400000;
  const map = new Map();
  if (data && typeof data === 'object') {
    for (const [ref, at] of Object.entries(data)) {
      if (Number(at) >= minAt) map.set(ref, Number(at));
    }
  }
  return map;
}

async function saveCopiedRefs(map) {
  await kv.set(COPIED_REFS_KEY, Object.fromEntries(map)).catch(() => {});
}

function floodSeconds(err) {
  const txt = `${err?.errorMessage || ''} ${err?.message || ''}`;
  const secs = Number(err?.seconds || (txt.match(/FLOOD_WAIT_?(\d+)/i) || [])[1] || 0);
  if (secs) return secs;
  return /FLOOD|SLOWMODE/i.test(txt) ? 30 : 0;
}

function isFloodError(err) {
  return floodSeconds(err) > 0;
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

/** Huella del contenido (sin etiquetas ni cabecera) para no copiar dos veces el mismo texto. */
function contentFingerprint(text) {
  const norm = String(text || '')
    .replace(/#tgsrc_[a-zA-Z0-9_\-]+/gi, '')
    .replace(/^🏟️?\s*[^\r\n]*\r?\n/, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  let h = 5381;
  for (let i = 0; i < norm.length; i++) h = ((h * 33) ^ norm.charCodeAt(i)) >>> 0;
  return `${norm.length}_${h.toString(36)}`;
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
      if (!existing.competition && ev.competition) {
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

  const peer = cachedStorageEntity ? await client.getInputEntity(cachedStorageEntity) : await resolvePeer(tg, client, storage);
  const sent = await sendWithFloodRetry(client, peer, {
    message: clean,
    linkPreview: false,
  });

  invalidateEventsCache();
  return sent;
}

/**
 * Sincroniza y lee los eventos del día:
 * 1. Lee Eventos::Deportes::tgstorage (eventos manuales y copias previas con etiqueta #tgsrc_).
 * 2. Lee las fuentes configuradas y copia UNA sola vez cada mensaje con eventos hacia
 *    Eventos::Deportes::tgstorage (se comprueba la etiqueta en el canal y un registro local).
 * 3. Muestra los eventos de hoy que hay en Eventos::Deportes::tgstorage (aunque no haya fuentes).
 * Si no se puede copiar, los eventos de las fuentes se muestran igualmente y se avisa del motivo.
 */
export async function fetchTodayEvents(tg, { force = false, onProgress } = {}) {
  const cached = getCachedEvents();
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;
  // Una sola sincronización a la vez: si ya hay una en marcha (↻ pulsado varias veces,
  // volver del reproductor…) se espera a esa en lugar de lanzar otra que copiaría lo mismo.
  if (inFlightSync) return inFlightSync;
  const canCopy = acquireSyncLock();
  inFlightSync = runSync(tg, { onProgress, canCopy })
    .finally(() => {
      inFlightSync = null;
      if (canCopy) releaseSyncLock();
    });
  return inFlightSync;
}

async function runSync(tg, { onProgress, canCopy = true } = {}) {
  const client = tg?.getClient?.() || tg?.client;
  if (!client) throw new Error('Cliente de Telegram no disponible');
  const sources = await loadEventSources();
  const range = getEffectiveDateRange();
  const total = sources.length + 1;

  const allEvents = [];
  const errors = [];
  const copiedRefs = new Set();
  const localRefs = await loadCopiedRefs();
  const storageFingerprints = new Set();
  let copiedCount = 0;
  let copyFailures = 0;
  let lastCopyError = '';
  let copyStopped = !canCopy;
  let copyStopReason = canCopy ? '' : 'Otra ventana está sincronizando; esta solo lee.';
  let skippedForLimit = 0;

  // Carga previa de la agenda deportiva diaria de Telegra.ph para enriquecer mensajes sin hora o sin enlaces acestream
  const guideDate = range.startSec ? new Date(range.startSec * 1000) : new Date();
  const guideEvents = await fetchDailyTelegraphAgenda(guideDate).catch(e => {
    console.warn('[eventos] No se pudo leer la agenda de Telegraph:', e);
    return [];
  });

  onProgress?.({ index: 0, total, name: EVENTS_STORAGE_CHANNEL_TITLE });

  // 1. Canal central
  let storage = null;
  let storagePeer = null;
  try {
    storage = await findOrCreateEventsStorageChannel(tg, client);
    if (storage) storagePeer = cachedStorageEntity ? await client.getInputEntity(cachedStorageEntity) : await resolvePeer(tg, client, storage);
  } catch (e) {
    console.warn('[eventos] No se pudo inicializar canal central:', e);
    errors.push({ name: EVENTS_STORAGE_CHANNEL_TITLE, message: e?.message || String(e) });
  }

  // El registro local va ligado al canal concreto: si el canal cambia (p. ej. saliste del antiguo
  // y se ha creado uno nuevo), lo copiado al antiguo no impide copiarlo al nuevo.
  const localPrefix = storage ? `${String(storage.id)}|` : null;
  if (localPrefix) {
    for (const ref of localRefs.keys()) {
      if (ref.startsWith(localPrefix)) copiedRefs.add(ref.slice(localPrefix.length));
    }
  }

  // 2. Leer Eventos::Deportes::tgstorage (manuales + copias)
  if (storagePeer) {
    try {
      for await (const msg of client.iterMessages(storagePeer, { limit: MAX_STORAGE_SCAN_MESSAGES })) {
        if (!msg) continue;
        const msgDate = Number(msg.date || 0);
        if (msgDate < range.startSec) break;
        if (msgDate > range.endSec) continue;

        const rawText = expandMessageText(msg);
        if (!rawText) continue;

        // Registrar SIEMPRE la etiqueta (aunque este trozo no tenga enlaces) para no duplicar
        storageFingerprints.add(contentFingerprint(rawText));
        const refMatch = rawText.match(/#tgsrc_([a-zA-Z0-9_\-]+)/i);
        const srcTag = refMatch ? refMatch[1].replace(/_p\d+$/, '') : null;
        if (srcTag) copiedRefs.add(srcTag);
        if (msg.fwdFrom) {
          const fwdPeerId = msg.fwdFrom.fromId?.channelId || msg.fwdFrom.channelId;
          const fwdMsgId = msg.fwdFrom.channelPost || msg.fwdFrom.savedFromMsgId;
          if (fwdPeerId && fwdMsgId) copiedRefs.add(`fwd_${fwdPeerId}_${fwdMsgId}`);
        }
        if (!/https?:\/\//i.test(rawText)) continue;

        const isCopied = Boolean(srcTag);
        const header = rawText.match(/^🏟️?\s*([^\r\n]+)/m);
        const sourceName = isCopied ? (header ? header[1].trim() : 'Eventos (copiado)') : 'Manual (tgstorage)';
        const textForParse = rawText.replace(/#tgsrc_[a-zA-Z0-9_\-]+/gi, '');

        const storageEvents = parseEventsFromText(textForParse);
        enrichEventsWithGuide(storageEvents, guideEvents);
        for (const ev of storageEvents) {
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

  // 3. Fuentes configuradas: copiar lo nuevo una sola vez
  let idx = 0;
  for (const src of sources) {
    idx++;
    if (storage && String(src.id).replace(/^-100/, '') === String(storage.id).replace(/^-100/, '')) continue;
    const name = src.topicTitle ? `${src.title} · ${src.topicTitle}` : src.title;
    onProgress?.({ index: idx, total, name });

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
        const events = parseEventsFromText(text);
        if (!events.length) continue;
        enrichEventsWithGuide(events, guideEvents);

        const refTag = `${sourceKey(src)}_${msg.id}`;
        const fp = contentFingerprint(text);
        // Ya copiado si está su etiqueta en el canal/registro o si el canal ya tiene ese mismo texto
        const alreadyCopied = copiedRefs.has(refTag) || copiedRefs.has(`fp_${fp}`) || storageFingerprints.has(fp);
        if (alreadyCopied) {
          copiedRefs.add(refTag);
          copiedRefs.add(`fp_${fp}`);
        }

        if (!alreadyCopied) {
          let copied = false;
          if (storagePeer && !copyStopped && copiedCount >= MAX_COPIES_PER_SYNC) {
            skippedForLimit++;
          } else if (storagePeer && !copyStopped) {
            try {
              const chunks = chunkText(`🏟️ ${name}\n\n${text}`, 3800);
              for (let i = 0; i < chunks.length; i++) {
                const tag = chunks.length > 1 ? `#tgsrc_${refTag}_p${i + 1}` : `#tgsrc_${refTag}`;
                await sendWithFloodRetry(client, storagePeer, { message: `${chunks[i]}\n\n${tag}`, linkPreview: false });
                // Se registra en cuanto sale el primer trozo: aunque falle el resto no se volverá a copiar
                if (i === 0) {
                  copiedRefs.add(refTag);
                  copiedRefs.add(`fp_${fp}`);
                  storageFingerprints.add(fp);
                  if (localPrefix) {
                    localRefs.set(localPrefix + refTag, Date.now());
                    localRefs.set(`${localPrefix}fp_${fp}`, Date.now());
                    await saveCopiedRefs(localRefs);
                  }
                }
                await wait(COPY_PAUSE_MS);
              }
              copied = true;
              copiedCount++;
            } catch (copyErr) {
              copyFailures++;
              lastCopyError = copyErr?.errorMessage || copyErr?.message || String(copyErr);
              console.warn('[eventos] No se pudo copiar mensaje a storage:', copyErr);
              // Ante un FLOOD se dejan de copiar mensajes en esta sincronización (no insistir)
              if (isFloodError(copyErr)) {
                copyStopped = true;
                copyStopReason = `Telegram ha limitado los envíos (${lastCopyError}). Se reanudará en la próxima sincronización.`;
              }
            }
          }
          // Si no se pudo copiar, se muestran igualmente desde la fuente
          if (!copied) {
            for (const ev of events) {
              allEvents.push({ ...ev, sourceKey: sourceKey(src), sourceTitle: name, messageId: msg.id });
            }
            continue;
          }
        }

        // Ya está (o acaba de quedar) en tgstorage: si se leyó del canal ya está en la lista;
        // si se acaba de copiar, se añade ahora para no tener que releer el canal.
        if (!alreadyCopied) {
          for (const ev of events) {
            allEvents.push({ ...ev, sourceKey: `storage_copied_${refTag}`, sourceTitle: name, messageId: msg.id });
          }
        } else if (!storagePeer) {
          for (const ev of events) {
            allEvents.push({ ...ev, sourceKey: sourceKey(src), sourceTitle: name, messageId: msg.id });
          }
        }
      }
    } catch (err) {
      console.warn('[eventos] Error leyendo fuente', name, err);
      errors.push({ name, message: err?.message || String(err) });
    }
  }

  if (copiedCount) await saveCopiedRefs(localRefs);
  if (copyFailures || copyStopReason) {
    errors.push({
      name: `Copia a ${EVENTS_STORAGE_CHANNEL_TITLE}`,
      message: copyStopReason || `${copyFailures} mensaje(s) no se pudieron copiar: ${lastCopyError}`,
    });
  }
  if (skippedForLimit) {
    console.info(`[eventos] ${skippedForLimit} mensaje(s) se copiarán en la próxima sincronización (límite anti-flood de ${MAX_COPIES_PER_SYNC}).`);
  }

  memoryCache = {
    dayKey: range.key,
    at: Date.now(),
    events: sortEvents(mergeDuplicates(allEvents)),
    errors,
    copiedCount,
    storageChannel: storage,
  };
  return memoryCache;
}

/**
 * Borra TODOS los mensajes del canal Eventos::Deportes::tgstorage (copias y eventos manuales)
 * y limpia el registro local de copias. Pensado para limpiar duplicados y hacer pruebas.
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

  await kv.set(COPIED_REFS_KEY, {}).catch(() => {});
  invalidateEventsCache();
  return { deleted, total: ids.length };
}
