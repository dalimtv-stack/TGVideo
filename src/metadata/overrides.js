// src/metadata/overrides.js
/**
 * Identificaciones manuales sincronizadas entre dispositivos.
 * Se guardan en el canal Perfiles::TGVideo::tgstorage como metadata_overrides_{ts}.json
 * Clave: title.id (id de canal, o "idCanal:idMensaje" para películas en canales por año).
 *
 * Borrados: una identificación borrada NO desaparece del JSON, se marca { deleted: true,
 * updated_at }. Antes se borraba la clave, y al volver a leer el JSON de Telegram (cada vez que
 * se abre un canal externo) la copia remota, que aún la tenía, la "resucitaba": por eso al
 * salir y volver a entrar en un canal reaparecían identificaciones ya borradas.
 */
import { createKV } from '../core/kv.js';

const kv = createKV();
const KV_KEY = 'metadata_overrides_v1';
let state = { v: 1, _syncMessageId: null, updated_at: 0, overrides: {} };
let syncRef = null;
let pushTimer = null;
// v0.9.95: índice tmdbId → override (antes cada consulta recorría TODAS las identificaciones; al abrir
// un perfil se consulta una vez por título, y con ~1000 títulos y ~1000 identificaciones eran
// millones de comparaciones). Se rehace en la primera consulta tras cualquier cambio.
let tmdbIndex = null;
const dirty = () => { tmdbIndex = null; };
const TOMBSTONE_TTL_MS = 120 * 24 * 3600 * 1000; // las marcas de borrado se olvidan a los 120 días

const isDeleted = (v) => Boolean(v && v.deleted);
// Claves «lib:…»: nombres personalizados y colecciones propias (library/libraryCustom.js). No son
// identificaciones de ningún título: la limpieza de identificaciones huérfanas no las toca.
const LIB_PREFIX = 'lib:';
const isLibKey = (k) => String(k).startsWith(LIB_PREFIX);

export function getOverride(key) {
  if (key == null) return null;
  const v = state.overrides[String(key)];
  return v && !isDeleted(v) ? v : null;
}

/** Busca un override por ID de TMDB (útil para reenvíos con otro messageId). */
export function getOverrideByTmdbId(tmdbId) {
  if (tmdbId == null || tmdbId === '') return null;
  if (!tmdbIndex) {
    tmdbIndex = new Map();
    // Mismo orden que antes (el primero que aparece gana)
    for (const v of Object.values(state.overrides || {})) {
      if (!v || isDeleted(v) || v.id == null) continue;
      const k = String(v.id);
      if (!tmdbIndex.has(k)) tmdbIndex.set(k, v);
    }
  }
  return tmdbIndex.get(String(tmdbId)) || null;
}

export async function loadOverrides(sync) {
  syncRef = sync || syncRef;
  const local = await kv.get(KV_KEY).catch(() => null);
  if (local?.overrides) { state = local; dirty(); }
  if (!syncRef?.pullMetadataOverrides) return state;
  try {
    const remote = await syncRef.pullMetadataOverrides({ ifDifferentThanMsgId: state._syncMessageId });
    if (remote?.overrides) {
      // Fusión: por entrada gana la más reciente
      const merged = { ...state.overrides };
      for (const [k, v] of Object.entries(remote.overrides)) {
        const l = merged[k];
        if (!l || (v?.updated_at || 0) >= (l?.updated_at || 0)) merged[k] = v;
      }
      state = {
        v: 1,
        _syncMessageId: remote._syncMessageId || state._syncMessageId,
        updated_at: Math.max(state.updated_at || 0, remote.updated_at || 0),
        overrides: merged,
      };
      dirty();
      dropOldTombstones();
      await kv.set(KV_KEY, state).catch(() => {});
    }
  } catch (e) {
    console.warn('[overrides] No se pudieron leer de Telegram', e);
  }
  return state;
}

function schedulePush() {
  if (!syncRef?.pushMetadataOverrides) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    syncRef.pushMetadataOverrides(state).catch(e => console.warn('[overrides] push falló', e));
  }, 1500);
}

export async function setOverride(key, meta, sync) {
  if (sync) syncRef = sync;
  const now = Date.now();
  state.overrides[String(key)] = { ...meta, rating: Number(meta?.rating) || 0, updated_at: now };
  dirty();
  state.updated_at = now;
  await kv.set(KV_KEY, state).catch(() => {});
  schedulePush();
}

function tombstone(key, now) {
  state.overrides[String(key)] = { deleted: true, updated_at: now };
  dirty();
}

function dropOldTombstones(now = Date.now()) {
  for (const [k, v] of Object.entries(state.overrides || {})) {
    if (isDeleted(v) && now - (Number(v.updated_at) || 0) > TOMBSTONE_TTL_MS) delete state.overrides[k];
  }
  dirty();
}

export async function removeOverride(key, sync) {
  if (sync) syncRef = sync;
  if (!getOverride(key)) return;
  const now = Date.now();
  tombstone(key, now);
  state.updated_at = now;
  await kv.set(KV_KEY, state).catch(() => {});
  schedulePush();
}

/** Elimina una lista de claves de overrides y sincroniza de inmediato a Telegram. */
export async function removeOverrides(keys = [], sync) {
  if (sync) syncRef = sync;
  let changed = false;
  const now = Date.now();
  for (const k of keys) {
    if (k != null && getOverride(k)) {
      tombstone(k, now);
      changed = true;
    }
  }
  if (changed) {
    state.updated_at = now;
    await kv.set(KV_KEY, state).catch(() => {});
    if (syncRef?.pushMetadataOverrides) {
      clearTimeout(pushTimer);
      await syncRef.pushMetadataOverrides(state).catch(e => console.warn('[overrides] push falló', e));
    }
  }
}

/** Elimina overrides de títulos que ya no están en la videoteca. */
export async function pruneOverrides(validKeys = [], sync) {
  if (sync) syncRef = sync;
  const valid = new Set((validKeys || []).map(String));
  const now = Date.now();
  dropOldTombstones(now);
  const before = Object.keys(state.overrides || {}).filter(k => !isDeleted(state.overrides[k])).length;
  if (!before) return { removed: 0, bytes: 0 };
  const next = {};
  for (const [k, v] of Object.entries(state.overrides)) {
    if (isDeleted(v) || valid.has(String(k))) next[k] = v;
  }
  const validTmdb = new Set();
  for (const k of validKeys) {
    if (String(k).startsWith('tmdb:')) validTmdb.add(String(k).slice(5));
  }
  for (const [k, v] of Object.entries(state.overrides)) {
    if (next[k]) continue;
    if (v?.id != null && validTmdb.has(String(v.id))) next[k] = v;
  }
  for (const [k, v] of Object.entries(state.overrides)) {
    if (!next[k] && isLibKey(k)) next[k] = v;
  }
  // Lo que se poda también se marca como borrado, para que la copia remota no lo devuelva
  for (const k of Object.keys(state.overrides)) {
    if (!next[k]) next[k] = { deleted: true, updated_at: now };
  }
  const removed = before - Object.keys(next).filter(k => !isDeleted(next[k])).length;
  state = { v: 1, _syncMessageId: state._syncMessageId, updated_at: now, overrides: next };
  dirty();
  await kv.set(KV_KEY, state).catch(() => {});
  schedulePush();
  let bytes = 0;
  try { bytes = new Blob([JSON.stringify(state)]).size; } catch (_) {}
  return { removed, bytes };
}

export function getOverridesSizeBytes() {
  try { return new Blob([JSON.stringify(state)]).size; } catch { return 0; }
}

export function getAllOverrideKeys() {
  return Object.keys(state.overrides || {}).filter(k => !isDeleted(state.overrides[k]) && !isLibKey(k));
}

/** Entradas vivas [clave, valor] cuyas claves empiezan por `prefix` (p. ej. «lib:ccol:»). */
export function listOverrideEntries(prefix = '') {
  const p = String(prefix);
  return Object.entries(state.overrides || {}).filter(([k, v]) => k.startsWith(p) && !isDeleted(v));
}
