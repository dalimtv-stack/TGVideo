// src/skins/androidtv/tvSkinPrefs.js
// Preferencias de la skin "Android TV" (por dispositivo) y contadores de novedades (por perfil).
// - La skin se elige en Ajustes > Skin y solo afecta a este dispositivo.
// - El contador de cada categoría cuenta lo subido desde la última vez que el perfil entró en ella.
//   En Deportes suma además los eventos en directo que el perfil aún no ha visto.
// - Los contadores (los «números rojos») se guardan también en el JSON del perfil en Telegram
//   (profile.tv_seen) para que entrar en una categoría en un equipo los ponga a cero en todos.
import { patchRemoteProfile } from '../../settings/profileSync.js';

const SKIN_KEY = 'tgvideo_device_skin';
const WAVES_KEY = 'tgvideo_tv_waves';
const FIRST_RUN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // primera vez: novedades de los últimos 7 días

export const SKIN_OPTIONS = [
  { id: 'default', label: 'Predeterminada' },
  { id: 'androidtv', label: 'Android TV' },
];

const safeGet = (key) => { try { return localStorage.getItem(key); } catch (_) { return null; } };
const safeSet = (key, value) => { try { localStorage.setItem(key, value); } catch (_) {} };

export function getDeviceSkin() {
  return safeGet(SKIN_KEY) === 'androidtv' ? 'androidtv' : 'default';
}

export function setDeviceSkin(skin) {
  safeSet(SKIN_KEY, skin === 'androidtv' ? 'androidtv' : 'default');
}

export function isTvSkinActive() {
  return getDeviceSkin() === 'androidtv';
}

/** Fondo de ondas animado (activado por defecto; se puede apagar en equipos lentos). */
export function getTvWaves() {
  return safeGet(WAVES_KEY) !== '0';
}

export function setTvWaves(enabled) {
  safeSet(WAVES_KEY, enabled ? '1' : '0');
}

// ---------------------------------------------------------------- contadores de novedades
const seenKey = (profileId) => `tgvideo_tv_seen_${profileId || 'default'}`;
const todayStr = () => new Date().toISOString().slice(0, 10);

/** Fecha de subida en ms (Telegram usa segundos). */
export function uploadMs(t) {
  const d = Number(t?.ultimoMensajeFecha || 0);
  if (!d) return 0;
  return d < 1e12 ? d * 1000 : d;
}

export function liveEventKey(ev) {
  return `${ev?.time || ''}|${ev?.title || ''}`;
}

function loadSeen(profileId) {
  let data = {};
  try { data = JSON.parse(safeGet(seenKey(profileId)) || '{}') || {}; } catch (_) { data = {}; }
  // Lo que traía el perfil al abrirlo (JSON de Telegram) también cuenta.
  const prof = typeof window !== 'undefined' ? window.currentProfile : null;
  if (prof && prof.id === profileId && prof.tv_seen && typeof prof.tv_seen === 'object') {
    data = mergeSeenData(data, prof.tv_seen);
  }
  // Los eventos vistos solo valen para el día en curso
  if (data.liveDay !== todayStr()) { data.liveDay = todayStr(); data.liveKeys = []; }
  if (!Array.isArray(data.liveKeys)) data.liveKeys = [];
  return data;
}

function saveSeen(profileId, data) {
  safeSet(seenKey(profileId), JSON.stringify(data));
}

/** Une dos estados de «visto»: por categoría gana la fecha más reciente; eventos del día, la unión. */
function mergeSeenData(a = {}, b = {}) {
  const out = { liveDay: todayStr(), liveKeys: [] };
  for (const src of [a, b]) {
    if (!src || typeof src !== 'object') continue;
    for (const [k, v] of Object.entries(src)) {
      if (k === 'liveDay' || k === 'liveKeys') continue;
      const n = Number(v) || 0;
      if (n > (Number(out[k]) || 0)) out[k] = n;
    }
    if (src.liveDay === todayStr() && Array.isArray(src.liveKeys)) out.liveKeys.push(...src.liveKeys);
  }
  out.liveKeys = [...new Set(out.liveKeys)].slice(-300);
  return out;
}

/** Incorpora lo que llegó de Telegram (otro dispositivo) a este equipo. Llamar tras pullProfile. */
export function mergeRemoteSeen(profileId, remoteSeen) {
  if (!profileId || !remoteSeen || typeof remoteSeen !== 'object') return;
  const before = loadSeen(profileId);
  const next = mergeSeenData(before, remoteSeen);
  saveSeen(profileId, next);
  // Solo si ha cambiado algo: el Inicio de la TV actualiza el texto de sus contadores (tvLive.js)
  if (JSON.stringify(before) !== JSON.stringify(next) && typeof window !== 'undefined') {
    try { window.dispatchEvent(new CustomEvent('tgvideo:tv-seen-changed', { detail: { profileId } })); } catch (_) {}
  }
}

// Subida agrupada: entrar y salir de categorías no debe subir el JSON del perfil cada vez.
const PUSH_DELAY_MS = 15000;
let pushTimer = null;
function schedulePushSeen(profileId) {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const profile = typeof window !== 'undefined' ? window.currentProfile : null;
    const sync = typeof window !== 'undefined' ? window.sync : null;
    if (!profile || profile.id !== profileId || !sync) return;
    const local = loadSeen(profileId);
    profile.tv_seen = local;
    patchRemoteProfile(profile, sync, (remote) => ({
      ...remote,
      tv_seen: mergeSeenData(remote.tv_seen, local),
    }), 'contadores de novedades').then((changed) => {
      if (changed?.tv_seen) mergeRemoteSeen(profileId, changed.tv_seen);
    });
  }, PUSH_DELAY_MS);
}

/**
 * Número de novedades de una categoría para el perfil.
 * @param {string} profileId
 * @param {string} sectionId  peliculas | series | colecciones | deportes
 * @param {object[]} items    títulos de la categoría
 * @param {object[]} liveEvents eventos en directo ahora (solo Deportes)
 */
export function countNews(profileId, sectionId, items = [], liveEvents = []) {
  const seen = loadSeen(profileId);
  const since = Number(seen[sectionId]) || (Date.now() - FIRST_RUN_WINDOW_MS);
  let count = 0;
  for (const t of items) if (uploadMs(t) > since) count++;
  if (sectionId === 'deportes') {
    const keys = new Set(seen.liveKeys);
    for (const ev of liveEvents) if (!keys.has(liveEventKey(ev))) count++;
  }
  return count;
}

/** Reinicia el contador al entrar en la categoría. */
export function markSectionSeen(profileId, sectionId, liveEvents = []) {
  const seen = loadSeen(profileId);
  seen[sectionId] = Date.now();
  if (sectionId === 'deportes') {
    const keys = new Set(seen.liveKeys);
    liveEvents.forEach(ev => keys.add(liveEventKey(ev)));
    seen.liveKeys = [...keys].slice(-300);
  }
  saveSeen(profileId, seen);
  schedulePushSeen(profileId);
}

export function badgeText(n) {
  return n > 99 ? '99+' : String(n);
}
