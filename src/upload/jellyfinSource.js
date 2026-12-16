// src/upload/jellyfinSource.js
// Lee un enlace de Jellyfin (página del elemento, enlace de descarga o de stream),
// obtiene sus datos (nombre de archivo, tamaño, TMDB, temporada/episodio, duración…)
// y prepara un RemoteFile que se sube a Telegram sin guardarse en el dispositivo.
import { CapacitorHttp } from '@capacitor/core';
import { RemoteFile, fetchRange, isNativeAndroid } from './remoteFile.js';
import { networkErrorFor } from './mixedContent.js';

const KEYS_STORAGE = 'tgvideo_jellyfin_keys';
const ID_RE = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIME_BY_EXT = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
  avi: 'video/x-msvideo', mov: 'video/quicktime', ts: 'video/mp2t', m2ts: 'video/mp2t', wmv: 'video/x-ms-wmv',
};

/** Lee el mapa de claves guardadas (servidor normalizado → clave). */
function readKeyMap() {
  try {
    const map = JSON.parse(localStorage.getItem(KEYS_STORAGE) || '{}');
    return map && typeof map === 'object' ? map : {};
  } catch (_) { return {}; }
}

/** Nombre del equipo sin protocolo ni puerto (http/https y :8096 cuentan como el mismo servidor). */
function hostOf(base) {
  try { return new URL(String(base || '').trim()).hostname.toLowerCase(); } catch (_) { return ''; }
}

/**
 * Clave API guardada para un servidor (solo en este dispositivo).
 * Busca primero la dirección exacta; si no, la misma máquina con otro protocolo, puerto o subruta
 * (p. ej. guardada con https://… o :8096 y ahora el enlace llega con http://… sin puerto).
 */
export function getSavedJellyfinKey(baseUrl) {
  const map = readKeyMap();
  const exact = map[normalizeBase(baseUrl)];
  if (exact) return exact;
  const host = hostOf(baseUrl);
  if (!host) return '';
  const sameHost = Object.keys(map).filter(k => map[k] && hostOf(k) === host);
  return sameHost.length ? map[sameHost[sameHost.length - 1]] : '';
}

export function saveJellyfinKey(baseUrl, key) {
  const base = normalizeBase(baseUrl);
  if (!base) return;
  try {
    const map = readKeyMap();
    const clean = String(key || '').trim();
    if (clean) {
      // Una sola clave por máquina: se sustituyen las variantes antiguas (otro protocolo/puerto)
      const host = hostOf(base);
      for (const k of Object.keys(map)) if (k !== base && host && hostOf(k) === host) delete map[k];
      map[base] = clean;
    } else {
      delete map[base];
    }
    localStorage.setItem(KEYS_STORAGE, JSON.stringify(map));
  } catch (err) {
    console.warn('[jellyfin] No se pudo guardar la clave API en este dispositivo:', err);
  }
}

function normalizeBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Admite:
 *  - https://servidor/web/#/details?id=ID&serverId=…   (también #!/details, /web/index.html#…)
 *  - https://servidor/Items/ID/Download?api_key=CLAVE
 *  - https://servidor/Videos/ID/stream(.mkv)?static=true&api_key=CLAVE
 *  - Servidor con subruta (https://dominio/jellyfin/…)
 */
export function parseJellyfinUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Pega el enlace de Jellyfin');
  let u;
  try { u = new URL(text); } catch (_) { throw new Error('El enlace no es una URL válida'); }

  const params = new URLSearchParams(u.search);
  // Parámetros dentro del hash (#/details?id=…)
  const hash = u.hash || '';
  const qIdx = hash.indexOf('?');
  const hashParams = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : '');

  const path = u.pathname;
  const lower = path.toLowerCase();
  let basePath = path;
  let id = '';

  const m = path.match(/^(.*?)\/(items|videos)\/([0-9a-f-]{32,36})(?:\/|$)/i);
  if (m) {
    basePath = m[1];
    id = m[3];
  } else {
    const webIdx = lower.indexOf('/web');
    basePath = webIdx >= 0 ? path.slice(0, webIdx) : path.replace(/\/+$/, '');
    id = hashParams.get('id') || params.get('id') || params.get('itemId') || '';
  }
  id = String(id || '').trim();
  if (!ID_RE.test(id)) {
    throw new Error('No encuentro el identificador del elemento en el enlace. Abre la ficha de la película o del episodio en Jellyfin y copia la dirección o el enlace de descarga.');
  }
  const apiKey = params.get('api_key') || params.get('ApiKey') || params.get('apikey') || hashParams.get('api_key') || '';
  const baseUrl = `${u.protocol}//${u.host}${basePath.replace(/\/+$/, '')}`;
  return { baseUrl, itemId: id.replace(/-/g, ''), apiKey };
}

function withKey(url, apiKey) {
  const sep = url.includes('?') ? '&' : '?';
  const k = encodeURIComponent(apiKey);
  return `${url}${sep}api_key=${k}&ApiKey=${k}`;
}

async function getJson(url) {
  if (isNativeAndroid() && CapacitorHttp?.request) {
    const res = await CapacitorHttp.request({ method: 'GET', url, headers: { Accept: 'application/json' }, responseType: 'json', connectTimeout: 20000, readTimeout: 20000 });
    if (res.status < 200 || res.status >= 300) throw statusError(res.status);
    return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  }
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  } catch (err) {
    throw networkErrorFor(url, 'No se pudo conectar con el servidor Jellyfin. Comprueba que la dirección es accesible desde este equipo y que el servidor permite conexiones desde esta web (CORS).', 'El servidor Jellyfin');
  }
  if (!res.ok) throw statusError(res.status);
  return res.json();
}

function statusError(status) {
  const e = new Error(status === 401 || status === 403
    ? 'Jellyfin ha rechazado la clave API (HTTP ' + status + ')'
    : status === 404 ? 'Jellyfin no encuentra ese elemento (HTTP 404)' : `Jellyfin respondió con un error (HTTP ${status})`);
  e.httpStatus = status;
  return e;
}

async function getBytes(url) {
  if (isNativeAndroid() && CapacitorHttp?.request) {
    const res = await CapacitorHttp.request({ method: 'GET', url, responseType: 'arraybuffer', connectTimeout: 15000, readTimeout: 15000 });
    if (res.status < 200 || res.status >= 300) return null;
    const bin = atob(String(res.data || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
}

async function fetchItem(baseUrl, itemId, apiKey) {
  const fields = 'Path,MediaSources,MediaStreams,ProviderIds,Overview,OfficialRating,ProductionYear,PremiereDate';
  try {
    const list = await getJson(withKey(`${baseUrl}/Items?ids=${itemId}&fields=${fields}&enableImages=true`, apiKey));
    const item = list?.Items?.[0];
    if (item) return item;
  } catch (err) {
    if (err?.httpStatus === 401 || err?.httpStatus === 403) throw err;
    if (!err?.httpStatus) throw err;
  }
  return getJson(withKey(`${baseUrl}/Items/${itemId}?fields=${fields}`, apiKey));
}

function baseName(p) {
  return String(p || '').split(/[\\/]/).pop() || '';
}

function buildFileName(item, source) {
  const fromPath = baseName(source?.Path || item?.Path);
  if (fromPath && /\.[a-z0-9]{2,5}$/i.test(fromPath)) return fromPath;
  const container = String(source?.Container || item?.Container || 'mkv').split(',')[0].trim() || 'mkv';
  if (item?.Type === 'Episode') {
    const s = item.ParentIndexNumber || 1;
    const e = String(item.IndexNumber || 1).padStart(2, '0');
    return `${item.SeriesName || item.Name} - ${s}x${e}.${container}`;
  }
  const year = item?.ProductionYear ? ` (${item.ProductionYear})` : '';
  return `${item?.Name || 'video'}${year}.${container}`;
}

/** Elige una URL de descarga del archivo original que admita Range. */
async function pickDownloadUrl(baseUrl, itemId, apiKey, sourceId) {
  const candidates = [
    withKey(`${baseUrl}/Items/${itemId}/Download`, apiKey),
    withKey(`${baseUrl}/Videos/${itemId}/stream?static=true${sourceId ? `&mediaSourceId=${sourceId}` : ''}`, apiKey),
  ];
  let lastErr = null;
  for (const url of candidates) {
    try {
      // Comprobación mínima: pide solo los 2 primeros bytes (valida acceso, CORS y Range)
      await fetchRange(url, 0, 2);
      return url;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr && !lastErr.httpStatus && !isNativeAndroid()) {
    throw networkErrorFor(baseUrl, 'Jellyfin no deja leer el archivo desde esta web (CORS o descargas parciales). Prueba desde la APK o revisa en Jellyfin › Panel › Redes los dominios permitidos (CORS).', 'El servidor Jellyfin');
  }
  throw lastErr || new Error('No se pudo acceder al archivo en Jellyfin');
}

/**
 * Analiza el enlace y devuelve { file: RemoteFile, info } listo para el formulario de subida.
 * @param {string} rawUrl
 * @param {string} [apiKeyOverride]  clave escrita en el formulario (gana a la del enlace y a la guardada)
 * @param {object} [opts]
 * @param {(baseUrl:string, apiKey:string)=>void} [opts.onKeyAccepted]  se llama en cuanto Jellyfin
 *        acepta la clave (antes de comprobar la descarga), venga del formulario o del propio enlace,
 *        para poder recordarla aunque después falle la lectura del archivo (CORS, contenido mixto…).
 */
export async function resolveJellyfinItem(rawUrl, apiKeyOverride = '', opts = {}) {
  const { baseUrl, itemId, apiKey: urlKey } = parseJellyfinUrl(rawUrl);
  const apiKey = String(apiKeyOverride || urlKey || getSavedJellyfinKey(baseUrl) || '').trim();
  if (!apiKey) {
    const e = new Error('Falta la clave API de Jellyfin (Panel de control › Claves API). El enlace no la incluye.');
    e.needsKey = true;
    e.baseUrl = baseUrl;
    throw e;
  }
  // http:// desde la web https: ya no se rechaza de antemano. Si el usuario ha permitido el «contenido
  // no seguro» para esta web funciona; si no, el fallo de conexión explica cómo permitirlo.

  const item = await fetchItem(baseUrl, itemId, apiKey);
  if (!item) throw new Error('Jellyfin no devolvió datos de ese elemento');
  // La clave funciona: avisar para recordarla (también si venía dentro del enlace)
  if (typeof opts.onKeyAccepted === 'function') {
    try { opts.onKeyAccepted(baseUrl, apiKey); } catch (_) {}
  }
  if (item.Type && !['Movie', 'Episode', 'Video', 'MusicVideo'].includes(item.Type)) {
    throw new Error(`El enlace apunta a "${item.Name}" (${item.Type}), no a un vídeo concreto. Abre la película o el episodio.`);
  }
  const source = Array.isArray(item.MediaSources) ? item.MediaSources[0] : null;
  const size = Number(source?.Size || 0);
  if (!size) throw new Error('Jellyfin no indica el tamaño del archivo; no se puede subir sin descargarlo');

  const name = buildFileName(item, source);
  const ext = (name.match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase();
  const streams = source?.MediaStreams || item.MediaStreams || [];
  const video = streams.find(s => s.Type === 'Video') || {};

  let seriesTmdbId = '';
  if (item.Type === 'Episode' && item.SeriesId) {
    try {
      const series = await fetchItem(baseUrl, item.SeriesId, apiKey);
      seriesTmdbId = series?.ProviderIds?.Tmdb || '';
    } catch (_) {}
  }

  const url = await pickDownloadUrl(baseUrl, itemId, apiKey, source?.Id);

  const thumbCandidates = item.Type === 'Episode'
    ? ['Primary', 'Thumb']
    : ['Backdrop', 'Thumb', 'Primary'];
  // La clave puede cambiarse después con la subida en marcha (file.resumeSource.apiKey)
  const getThumb = async () => {
    const key = file?.resumeSource?.apiKey || apiKey;
    for (const kind of thumbCandidates) {
      const bytes = await getBytes(withKey(`${baseUrl}/Items/${itemId}/Images/${kind}?maxWidth=320&quality=80&format=Jpg`, key)).catch(() => null);
      if (bytes && bytes.length > 500) return new File([bytes], 'thumb.jpg', { type: 'image/jpeg' });
    }
    return null;
  };

  const file = new RemoteFile({
    url,
    size,
    name,
    type: MIME_BY_EXT[ext] || 'video/x-matroska',
    origin: 'jellyfin',
    probeInfo: {
      duration: item.RunTimeTicks ? Math.round(item.RunTimeTicks / 1e7) : 0,
      width: video.Width || 0,
      height: video.Height || 0,
      getThumb,
    },
  });

  // Lo necesario para retomar la subida en otro equipo sin volver a pegar el enlace (uploadJobs.js)
  file.resumeSource = { kind: 'jellyfin', baseUrl, itemId, apiKey };

  const info = {
    baseUrl,
    apiKey,
    itemId,
    type: item.Type,
    name: item.Name || '',
    seriesName: item.SeriesName || '',
    season: item.ParentIndexNumber || null,
    episode: item.IndexNumber || null,
    year: item.ProductionYear || (item.PremiereDate ? String(item.PremiereDate).slice(0, 4) : ''),
    overview: item.Overview || '',
    tmdbId: item.Type === 'Episode' ? seriesTmdbId : (item.ProviderIds?.Tmdb || ''),
    rating: item.CommunityRating || '',
  };
  return { file, info };
}

/**
 * Comprueba una clave API nueva para un elemento ya elegido (subida en cola, en marcha o interrumpida).
 * Valida que Jellyfin la acepta, que el archivo sigue teniendo el mismo tamaño y que se puede leer por
 * partes. Devuelve { url } con la dirección de descarga que usa esa clave.
 * @param {{ baseUrl: string, itemId: string }} source
 * @param {string} apiKey
 * @param {number} [expectedSize]
 */
export async function checkJellyfinKey(source, apiKey, expectedSize = 0) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Escribe la clave API de Jellyfin');
  const baseUrl = String(source?.baseUrl || '').replace(/\/+$/, '');
  const itemId = String(source?.itemId || '');
  if (!baseUrl || !itemId) throw new Error('La subida no tiene los datos del servidor Jellyfin');
  let item;
  try {
    item = await fetchItem(baseUrl, itemId, key);
  } catch (err) {
    if (err?.httpStatus === 401 || err?.httpStatus === 403) throw new Error(`Jellyfin rechaza esa clave API (HTTP ${err.httpStatus})`);
    throw err;
  }
  if (!item) throw new Error('Jellyfin no devolvió datos de ese elemento con esa clave');
  const ms = Array.isArray(item.MediaSources) ? item.MediaSources[0] : null;
  const size = Number(ms?.Size || 0);
  if (expectedSize && size && size !== Number(expectedSize)) {
    throw new Error('Con esa clave Jellyfin da un archivo de otro tamaño: no es el mismo archivo.');
  }
  const url = await pickDownloadUrl(baseUrl, itemId, key, ms?.Id);
  return { url };
}
