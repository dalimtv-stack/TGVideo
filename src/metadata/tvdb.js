// src/metadata/tvdb.js
// Integración con la API v4 de TheTVDB para enriquecer metadatos de episodios de series
// cuando falten en TMDB en castellano o tengan nombres genéricos ("Episodio 1", etc.).

import { getTvdbKey, getTvdbPin, isTvdbConfigured } from '../settings/global.js';

const TVDB_API = 'https://api4.thetvdb.com/v4';
const TVDB_ARTWORK_BASE = 'https://artworks.thetvdb.com';

// Cache en memoria del token JWT de sesión
let cachedToken = null;
let tokenExpiresAt = 0;

// Caches en memoria para no repetir peticiones innecesarias
const tvdbSeriesEpisodesCache = new Map(); // key: `${tvdbId}_${lang}` -> Array
const tvdbSeasonEpisodesCache = new Map(); // key: `${tvdbId}_s${sNum}_${lang}` -> Array

/**
 * Valida una clave API (y PIN opcional) de TheTVDB v4 intentando autenticar en /login.
 * @param {string} apiKey
 * @param {string} [pin]
 * @returns {Promise<boolean>}
 */
export async function validateTvdbKey(apiKey, pin = '') {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Introduce una clave API válida de TheTVDB v4.');
  }
  const cleanKey = apiKey.trim();
  const cleanPin = typeof pin === 'string' ? pin.trim() : '';

  const body = { apikey: cleanKey };
  if (cleanPin) body.pin = cleanPin;

  let resp;
  try {
    resp = await fetch(`${TVDB_API}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (err) {
    throw new Error(`Error de conexión con TheTVDB: ${err.message || err}`);
  }

  if (resp.status === 401 || !resp.ok) {
    let msg = 'La clave de TheTVDB no es válida o requiere PIN de suscriptor.';
    try {
      const errJson = await resp.json();
      if (errJson?.message) msg = `TheTVDB: ${errJson.message}`;
    } catch (_) {}
    throw new Error(msg);
  }

  const json = await resp.json().catch(() => null);
  if (!json?.data?.token) {
    throw new Error('TheTVDB no devolvió un token de acceso válido.');
  }
  return true;
}

/**
 * Obtiene el token de autenticación Bearer de TheTVDB v4.
 * Si el token en memoria está vigente, lo reutiliza.
 */
async function getTvdbToken(signal) {
  const apiKey = getTvdbKey();
  if (!apiKey) return null;
  const pin = getTvdbPin();

  const now = Date.now();
  if (cachedToken && tokenExpiresAt > now + 60000) {
    return cachedToken;
  }

  const body = { apikey: apiKey.trim() };
  if (pin && typeof pin === 'string' && pin.trim()) {
    body.pin = pin.trim();
  }

  const resp = await fetch(`${TVDB_API}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });

  if (!resp.ok) {
    cachedToken = null;
    tokenExpiresAt = 0;
    const errJson = await resp.json().catch(() => null);
    throw new Error(errJson?.message || `TheTVDB autenticación falló (${resp.status})`);
  }

  const json = await resp.json();
  if (json?.data?.token) {
    cachedToken = json.data.token;
    // El token de TVDB dura 1 mes; renovamos preventivamente a los 7 días
    tokenExpiresAt = now + 7 * 24 * 60 * 60 * 1000;
    return cachedToken;
  }
  return null;
}

/**
 * Realiza una petición GET autorizada a la API v4 de TheTVDB con reintento si expira el token.
 */
async function tvdbRequest(path, signal, retryAuth = true) {
  const token = await getTvdbToken(signal);
  if (!token) return null;

  const resp = await fetch(`${TVDB_API}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    },
    signal
  });

  if (resp.status === 401 && retryAuth) {
    cachedToken = null;
    tokenExpiresAt = 0;
    return tvdbRequest(path, signal, false);
  }
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(`TheTVDB error (${resp.status}): ${path}`);
  }
  return resp.json();
}

/**
 * Normaliza la URL de imagen de episodio de TheTVDB.
 */
function normalizeTvdbImage(imgPath) {
  if (!imgPath || typeof imgPath !== 'string') return null;
  const s = imgPath.trim();
  if (!s) return null;
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  return `${TVDB_ARTWORK_BASE}${s.startsWith('/') ? '' : '/'}${s}`;
}

/**
 * Obtiene todos los episodios de una serie desde TheTVDB en el idioma especificado (por defecto 'spa').
 * @param {number|string} tvdbId
 * @param {string} [lang='spa'] Código ISO-639-2 de 3 letras ('spa', 'eng', etc.)
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array>} Lista normalizada de episodios
 */
export async function fetchTvdbSeriesEpisodes(tvdbId, lang = 'spa', signal) {
  if (!tvdbId || !isTvdbConfigured()) return [];
  const cleanId = String(tvdbId).trim();
  const cacheKey = `${cleanId}_${lang}`;

  if (tvdbSeriesEpisodesCache.has(cacheKey)) {
    return tvdbSeriesEpisodesCache.get(cacheKey);
  }

  try {
    let allEpisodes = [];
    let page = 0;
    let hasMore = true;
    const MAX_PAGES = 5; // hasta 2500 episodios por serie

    while (hasMore && page < MAX_PAGES) {
      if (signal?.aborted) break;
      const data = await tvdbRequest(`/series/${encodeURIComponent(cleanId)}/episodes/default/${lang}?page=${page}`, signal);
      const epRaw = data?.data?.episodes || data?.data?.series?.episodes || (Array.isArray(data?.data) ? data.data : []);

      if (Array.isArray(epRaw) && epRaw.length > 0) {
        for (const ep of epRaw) {
          allEpisodes.push({
            id: ep.id,
            episode_number: Number(ep.number),
            season_number: Number(ep.seasonNumber),
            name: ep.name ? String(ep.name).trim() : '',
            overview: ep.overview ? String(ep.overview).trim() : '',
            still_path: normalizeTvdbImage(ep.image),
            air_date: ep.aired || null
          });
        }
        if (data?.links?.next || epRaw.length >= 500) {
          page++;
        } else {
          hasMore = false;
        }
      } else {
        hasMore = false;
      }
    }

    tvdbSeriesEpisodesCache.set(cacheKey, allEpisodes);
    return allEpisodes;
  } catch (err) {
    if (err?.name !== 'AbortError') {
      console.warn(`[TheTVDB] Error al consultar episodios de serie ${cleanId} (${lang}):`, err.message || err);
    }
    return [];
  }
}

/**
 * Obtiene los episodios de una temporada específica de TheTVDB.
 * @param {number|string} tvdbId
 * @param {number} [seasonNumber=1]
 * @param {string} [lang='spa']
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array>}
 */
export async function fetchTvdbSeasonEpisodes(tvdbId, seasonNumber = 1, lang = 'spa', signal) {
  if (!tvdbId || !isTvdbConfigured()) return [];
  const cleanId = String(tvdbId).trim();
  const sNum = Math.max(0, Number(seasonNumber) || 1);
  const cacheKey = `${cleanId}_s${sNum}_${lang}`;

  if (tvdbSeasonEpisodesCache.has(cacheKey)) {
    return tvdbSeasonEpisodesCache.get(cacheKey);
  }

  const allEps = await fetchTvdbSeriesEpisodes(cleanId, lang, signal);
  const seasonEps = allEps.filter(e => e.season_number === sNum);

  tvdbSeasonEpisodesCache.set(cacheKey, seasonEps);
  return seasonEps;
}

/**
 * Limpia las cachés en memoria de TheTVDB (útil al cambiar o refrescar configuración).
 */
export function clearTvdbCache() {
  tvdbSeriesEpisodesCache.clear();
  tvdbSeasonEpisodesCache.clear();
  cachedToken = null;
  tokenExpiresAt = 0;
}
