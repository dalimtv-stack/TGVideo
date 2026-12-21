// src/metadata/tmdbMisses.js
// Recuerda los títulos que TMDB no supo identificar para no reintentarlos en cada arranque.
// Antes, en el Fire TV, se volvían a buscar ~100 títulos (y ~23 s de trabajo en segundo plano) cada vez
// que se abría la app. Se reintentan pasadas 12 h, si cambia el título (nombre o nº de archivos) o al
// identificar a mano.
import { getTmdbKey } from '../settings/global.js';
import { needsTmdbEnrichment } from '../library/titles.js';

const TMDB_MISS_KEY = 'tgvideo_tmdb_misses_v1';
// v0.9.95: 7 días (antes 12 h). Con «Actualizar videoteca» se reintentan siempre.
const TMDB_MISS_RETRY_MS = 7 * 24 * 3600 * 1000;
export function loadTmdbMisses() {
  try { return JSON.parse(localStorage.getItem(TMDB_MISS_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function tmdbMissKey(t) { return `${t.id}|${t.archivos?.length || 0}|${t.nombre || ''}`; }
export function isRecentTmdbMiss(misses, t) {
  const at = misses[tmdbMissKey(t)];
  return !!at && Date.now() - at < TMDB_MISS_RETRY_MS;
}
export function saveTmdbMisses(misses, attempted) {
  if (!getTmdbKey()) return; // sin clave TMDB no es un fallo de identificación: se reintenta al configurarla
  const now = Date.now();
  const next = {};
  for (const [k, at] of Object.entries(misses)) if (now - at < TMDB_MISS_RETRY_MS) next[k] = at;
  for (const t of attempted) {
    if (needsTmdbEnrichment(t)) next[tmdbMissKey(t)] = now; else delete next[tmdbMissKey(t)];
  }
  try { localStorage.setItem(TMDB_MISS_KEY, JSON.stringify(next)); } catch (_) {}
}
