// src/sync/profileFields.js
// Qué campos del perfil se comparten entre dispositivos y cuáles son solo de este equipo.
//
//  - COMPARTIDOS (viajan en perfil_<id>_*.json y se aplican en todos los equipos): nombre, avatar,
//    PIN, edad (age_limit / maxAgeRating), perfil infantil y orden de Novedades.
//    Cada cambio guarda su fecha en profile.fields_updated_at[campo]; al leer Telegram gana el valor
//    más reciente. Así un equipo con datos viejos no deshace lo que se cambió en otro.
//  - SOLO DE ESTE DISPOSITIVO (localStorage, nunca se leen de Telegram): reproductor y segundos de
//    salto. No se suben a nivel de perfil; lo propio de cada equipo vive en profile.devices[deviceId].

import { patchRemoteProfile } from '../settings/profileSync.js';

export const SHARED_PROFILE_FIELDS = ['name', 'avatar', 'pin', 'age_limit', 'maxAgeRating', 'is_kids', 'news'];
export const DEVICE_ONLY_FIELDS = ['player', 'skip_seconds'];
const CACHED_PROFILES_KEY = 'tgvideo_cached_profiles_v1';
const NEWS_KEY = (id) => `tgvideo_news_${id || 'default'}`;
const MAX_AGE_KEY = (id) => `tgvideo_max_age_${id}`;

function readCachedProfiles() {
  try { return JSON.parse(localStorage.getItem(CACHED_PROFILES_KEY) || '[]') || []; } catch (_) { return []; }
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const validNews = (v) => (v === 'release' ? 'release' : 'upload');

function readLocalNews(id) {
  if (typeof localStorage === 'undefined') return null;
  try { return JSON.parse(localStorage.getItem(NEWS_KEY(id)) || 'null'); } catch (_) { return null; }
}

/**
 * Orden de Novedades elegido en este equipo con una versión anterior: está en localStorage pero sin
 * `updated_at` (antes no se fechaba). Sin esto, al no tener fecha ninguno de los dos lados, ganaba
 * siempre lo que hubiera en Telegram y el cambio hecho en este equipo se perdía.
 * Si Telegram tampoco tiene fecha, se adopta lo local con la fecha de ahora (una sola vez: a partir
 * de ahí ya lleva `updated_at`) y applyRemoteProfileFields lo sube para el resto de equipos.
 * Si Telegram ya trae fecha (otro equipo lo cambió con esta versión), manda Telegram.
 * Solo lee una clave de localStorage: no afecta al arranque.
 */
export function adoptLegacyLocalNews(target, remote = null) {
  if (!target?.id) return false;
  const local = readLocalNews(target.id);
  if (!local || typeof local !== 'object' || (!local.movies && !local.series)) return false;
  const targetTs = Number(target.fields_updated_at?.news) || 0;
  if ('updated_at' in local) {
    // Ya fechado en este equipo (quizá por otra copia del perfil): que el objeto en memoria lo sepa
    const ts = Number(local.updated_at) || 0;
    if (ts > targetTs) {
      target.news = { movies: validNews(local.movies), series: validNews(local.series) };
      target.fields_updated_at = { ...(target.fields_updated_at || {}), news: ts };
    }
    return false;
  }
  if (targetTs || Number(remote?.fields_updated_at?.news)) return false;
  const base = target.news || remote?.news || {};
  const news = { movies: validNews(local.movies || base.movies), series: validNews(local.series || base.series) };
  const now = Date.now();
  target.news = news;
  target.fields_updated_at = { ...(target.fields_updated_at || {}), news: now };
  try { localStorage.setItem(NEWS_KEY(target.id), JSON.stringify({ ...news, updated_at: now })); } catch (_) {}
  console.info(`[sync] Perfil ${target.id}: orden de Novedades de una versión anterior adoptado (se fecha y se sube).`);
  return true;
}

/** Marca como recién cambiados (en este equipo) los campos indicados. */
export function stampProfileFields(profile, fields = []) {
  if (!profile) return profile;
  const now = Date.now();
  profile.fields_updated_at = { ...(profile.fields_updated_at || {}) };
  for (const f of fields) profile.fields_updated_at[f] = now;
  return profile;
}

/**
 * Aplica sobre `target` los campos compartidos de `remote` que sean más recientes (o iguales: sin
 * fechas en ninguno de los dos, manda Telegram). Devuelve la lista de campos que han cambiado.
 */
export function mergeSharedProfileFields(target, remote) {
  if (!target || !remote || typeof remote !== 'object') return [];
  adoptLegacyLocalNews(target, remote);
  const lt = target.fields_updated_at || {};
  const rt = remote.fields_updated_at || {};
  const changed = [];
  for (const f of SHARED_PROFILE_FIELDS) {
    if (!(f in remote) || remote[f] === undefined) continue;
    if (f === 'name' && !remote.name) continue;
    if ((Number(lt[f]) || 0) > (Number(rt[f]) || 0)) continue; // lo de este equipo es más nuevo
    if (!same(target[f], remote[f])) { target[f] = remote[f]; changed.push(f); }
  }
  const stamps = { ...lt };
  for (const [f, ts] of Object.entries(rt)) if ((Number(ts) || 0) > (Number(stamps[f]) || 0)) stamps[f] = ts;
  if (Object.keys(stamps).length) target.fields_updated_at = stamps;
  return changed;
}

/** Copia del perfil para subir a Telegram sin los ajustes que son solo de este dispositivo. */
export function stripDeviceOnlyFields(profile) {
  if (!profile || typeof profile !== 'object') return profile;
  const out = { ...profile };
  for (const f of DEVICE_ONLY_FIELDS) delete out[f];
  return out;
}

/** Ajustes de este equipo para un perfil (solo localStorage). */
export function localDeviceFields(profileId) {
  if (typeof localStorage === 'undefined') return { player: 'artplayer', skip_seconds: 10 };
  const player = localStorage.getItem('tgvideo_device_player') || localStorage.getItem(`tgvideo_player_${profileId}`) || 'artplayer';
  const skip = Number(localStorage.getItem('tgvideo_device_skip') || localStorage.getItem(`tgvideo_skip_${profileId}`)) || 10;
  return { player, skip_seconds: skip };
}

/**
 * Tras leer el perfil de Telegram: aplica los campos compartidos al perfil en memoria, los deja en
 * la caché de perfiles (para el selector del próximo arranque) y en las claves locales que leen
 * Novedades y el filtro de edad. Devuelve los campos que han cambiado.
 */
export function applyRemoteProfileFields(profile, remoteProfile, sync = null) {
  const changed = mergeSharedProfileFields(profile, remoteProfile);
  pushNewsIfRemoteOlder(profile, remoteProfile, sync);
  if (!changed.length || typeof localStorage === 'undefined') return changed;
  try {
    if (changed.includes('news') && profile.news) {
      // Sin fecha remota se guarda updated_at: 0 (no Date.now()): antes se le ponía la fecha de ahora
      // y un valor viejo de Telegram pasaba a ganar para siempre a cualquier cambio local sin fecha.
      const ts = Number(profile.fields_updated_at?.news) || 0;
      localStorage.setItem(NEWS_KEY(profile.id), JSON.stringify({ ...profile.news, updated_at: ts }));
    }
    if (changed.includes('maxAgeRating') && profile.maxAgeRating) localStorage.setItem(MAX_AGE_KEY(profile.id), profile.maxAgeRating);
    const cached = readCachedProfiles();
    const idx = cached.findIndex(p => p.id === profile.id);
    if (idx >= 0) {
      for (const f of changed) cached[idx][f] = profile[f];
      cached[idx].fields_updated_at = profile.fields_updated_at;
      localStorage.setItem(CACHED_PROFILES_KEY, JSON.stringify(cached));
    }
  } catch (_) {}
  console.info(`[sync] Perfil ${profile.id}: actualizado desde Telegram (${changed.join(', ')}).`);
  return changed;
}

/**
 * Si el orden de Novedades de este equipo es más reciente que el de Telegram (p. ej. recién adoptado
 * de una versión anterior, o un cambio cuya subida falló), se sube en segundo plano por la cola
 * secuencial de ajustes. Nunca bloquea el arranque.
 */
function pushNewsIfRemoteOlder(profile, remoteProfile, sync) {
  const lt = Number(profile?.fields_updated_at?.news) || 0;
  const rt = Number(remoteProfile?.fields_updated_at?.news) || 0;
  if (!profile?.news || lt <= rt) return;
  const s = sync || (typeof window !== 'undefined' ? window.sync : null);
  if (!s?.pullProfile || !s?.pushProfile) return;
  const news = { ...profile.news };
  patchRemoteProfile(profile, s, (rp) => {
    if ((Number(rp.fields_updated_at?.news) || 0) >= lt) return rp; // otro equipo lo cambió después
    return { ...rp, news, fields_updated_at: { ...(rp.fields_updated_at || {}), news: lt } };
  }, 'Novedades').catch(() => {});
}
