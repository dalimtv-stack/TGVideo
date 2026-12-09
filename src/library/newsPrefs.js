// src/library/newsPrefs.js
// Orden y límites de las filas "Novedades · Películas" y "Novedades · Series".
//  - 'upload':  fecha de subida a Telegram (más recientes primero)
//  - 'release': estreno (películas) / emisión del último capítulo (series)
import { patchRemoteProfile } from '../settings/profileSync.js';
import { stampProfileFields } from '../sync/profileFields.js';

export const NEWS_HOME_LIMIT = 20;
export const NEWS_GRID_LIMIT = 60;
export const NEWS_MODES = {
  upload: 'Fecha de subida a Telegram',
  release: 'Fecha de estreno / emisión',
};

const key = (profile) => `tgvideo_news_${profile?.id || 'default'}`;
const valid = (v) => (v === 'release' ? 'release' : 'upload');

// Gana el cambio más reciente: el guardado en este equipo (localStorage) o el que llegó de otro
// equipo por Telegram (profile.news + profile.fields_updated_at.news).
// Un valor local SIN `updated_at` es un cambio hecho con una versión anterior (antes no se fechaba):
// si Telegram tampoco trae fecha, manda lo local (sync/profileFields.js lo fecha y lo sube).
export function getNewsPrefs(profile) {
  let local = {};
  try { local = JSON.parse(localStorage.getItem(key(profile)) || '{}') || {}; } catch (_) {}
  const p = profile?.news || {};
  const remoteTs = Number(profile?.fields_updated_at?.news) || 0;
  const hasLocal = Boolean(local.movies || local.series);
  const legacyLocal = hasLocal && !('updated_at' in local);
  const localTs = Number(local.updated_at) || 0;
  let useRemote;
  if (!profile?.news || !hasLocal) useRemote = Boolean(profile?.news);
  else if (legacyLocal) useRemote = remoteTs > 0;
  else useRemote = remoteTs >= localTs;
  const src = useRemote ? p : { ...p, ...local };
  return { movies: valid(src.movies || p.movies), series: valid(src.series || p.series) };
}

// kind: 'movies' | 'series'. Guarda en el perfil, en el dispositivo y sincroniza en segundo plano.
export function setNewsPref(profile, kind, mode, sync) {
  const next = { ...getNewsPrefs(profile), [kind]: valid(mode) };
  const now = Date.now();
  profile.news = next;
  stampProfileFields(profile, ['news']);
  try { localStorage.setItem(key(profile), JSON.stringify({ ...next, updated_at: now })); } catch (_) {}
  const stamps = profile.fields_updated_at;
  // Cola secuencial compartida con el resto de ajustes: no pisa otros cambios recientes
  patchRemoteProfile(profile, sync, remoteProfile => ({
    ...remoteProfile,
    news: next,
    fields_updated_at: { ...(remoteProfile.fields_updated_at || {}), news: stamps.news },
  }), 'Novedades');
  return next;
}

const toMs = (d) => {
  if (!d) return 0;
  const ms = Date.parse(String(d).length === 4 ? `${d}-01-01` : d);
  return Number.isFinite(ms) ? ms : 0;
};

// Fecha de estreno (película) o de emisión del último capítulo (serie), en ms.
export function releaseTime(t) {
  if (t.tipo === 'serie') {
    let best = toMs(t.metadata?.last_air_date);
    for (const f of t.archivos || []) best = Math.max(best, toMs(f.metadata?.air_date));
    return best || toMs(t.metadata?.date) || toMs(t.yearHint);
  }
  const f = t.archivos?.[0];
  return toMs(t.metadata?.date) || toMs(f?.metadata?.date) || toMs(t.yearHint);
}

// Ordena (sin mutar) según el modo; en empate o sin fecha, desempata por subida.
export function sortNews(items, mode) {
  const up = (t) => t.ultimoMensajeFecha || 0;
  const list = [...items];
  if (mode === 'release') list.sort((a, b) => (releaseTime(b) - releaseTime(a)) || (up(b) - up(a)));
  else list.sort((a, b) => up(b) - up(a));
  return list;
}
