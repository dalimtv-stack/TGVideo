// src/sync/profileFields.js
// Qué campos del perfil se comparten entre dispositivos y cuáles son solo de este equipo.
//
//  - COMPARTIDOS (viajan en perfil_<id>_*.json y se aplican en todos los equipos): nombre, avatar,
//    PIN, edad (age_limit / maxAgeRating), perfil infantil y orden de Novedades.
//    Cada cambio guarda su fecha en profile.fields_updated_at[campo]; al leer Telegram gana el valor
//    más reciente. Así un equipo con datos viejos no deshace lo que se cambió en otro.
//  - SOLO DE ESTE DISPOSITIVO (localStorage, nunca se leen de Telegram): reproductor y segundos de
//    salto. No se suben a nivel de perfil; lo propio de cada equipo vive en profile.devices[deviceId].

export const SHARED_PROFILE_FIELDS = ['name', 'avatar', 'pin', 'age_limit', 'maxAgeRating', 'is_kids', 'news'];
export const DEVICE_ONLY_FIELDS = ['player', 'skip_seconds'];
const CACHED_PROFILES_KEY = 'tgvideo_cached_profiles_v1';
const NEWS_KEY = (id) => `tgvideo_news_${id || 'default'}`;
const MAX_AGE_KEY = (id) => `tgvideo_max_age_${id}`;

function readCachedProfiles() {
  try { return JSON.parse(localStorage.getItem(CACHED_PROFILES_KEY) || '[]') || []; } catch (_) { return []; }
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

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
export function applyRemoteProfileFields(profile, remoteProfile) {
  const changed = mergeSharedProfileFields(profile, remoteProfile);
  if (!changed.length || typeof localStorage === 'undefined') return changed;
  try {
    if (changed.includes('news') && profile.news) {
      const ts = Number(profile.fields_updated_at?.news) || Date.now();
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
