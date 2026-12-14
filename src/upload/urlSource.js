// src/upload/urlSource.js
// Enlace directo a un archivo de vídeo en cualquier servidor (no Jellyfin): comprueba que se
// puede leer por partes (HTTP Range), averigua tamaño y nombre, y prepara un RemoteFile que se
// sube a Telegram sin guardarse en el dispositivo.
import { CapacitorHttp } from '@capacitor/core';
import { RemoteFile, isNativeAndroid } from './remoteFile.js';
import { networkErrorFor } from './mixedContent.js';

const MIME_BY_EXT = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
  avi: 'video/x-msvideo', mov: 'video/quicktime', ts: 'video/mp2t', m2ts: 'video/mp2t', wmv: 'video/x-ms-wmv',
};
const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|webm|avi|mov|ts|m2ts|wmv|mpg|mpeg|flv|3gp)$/i;
const PROBE_TIMEOUT_MS = 20000;
const META_TIMEOUT_MS = 10000;

function headerGetter(headers) {
  if (!headers) return () => '';
  if (typeof headers.get === 'function') return (name) => headers.get(name) || '';
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  return (name) => lower[name.toLowerCase()] || '';
}

/** "bytes 0-1/123456" → 123456 */
function sizeFromContentRange(value) {
  const m = String(value || '').match(/\/\s*(\d+)\s*$/);
  return m ? Number(m[1]) : 0;
}

/** Nombre desde Content-Disposition (filename*=UTF-8''… o filename="…"). */
function nameFromDisposition(value) {
  const v = String(value || '');
  const star = v.match(/filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/);
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch (_) {} }
  const plain = v.match(/filename\s*=\s*"?([^";]+)"?/i);
  return plain ? plain[1].trim() : '';
}

function nameFromUrl(url) {
  try {
    const u = new URL(url);
    for (const key of ['filename', 'file', 'name']) {
      const q = u.searchParams.get(key);
      if (q && VIDEO_EXT_RE.test(q)) return q.split('/').pop();
    }
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(last);
  } catch (_) {
    return '';
  }
}

function cleanName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Valida el texto pegado y devuelve la URL normalizada. */
export function parseDirectUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Pega el enlace directo al archivo de vídeo');
  let u;
  try { u = new URL(text); } catch (_) { throw new Error('Eso no parece un enlace válido (debe empezar por http:// o https://)'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Solo se admiten enlaces http:// o https://');
  if (u.username || u.password) {
    throw new Error('Los enlaces con usuario y contraseña dentro (usuario:clave@servidor) no están admitidos; usa un enlace con token o clave en la dirección');
  }
  return u.href;
}

/** Pide los 2 primeros bytes y lee las cabeceras: { status, get(name), finalUrl } */
async function probeRequest(url, method = 'GET') {
  const headers = method === 'GET' ? { Range: 'bytes=0-1' } : {};
  if (isNativeAndroid() && CapacitorHttp?.request) {
    const res = await CapacitorHttp.request({
      method, url, headers, responseType: 'arraybuffer',
      connectTimeout: PROBE_TIMEOUT_MS, readTimeout: PROBE_TIMEOUT_MS,
    });
    return { status: res.status, get: headerGetter(res.headers), finalUrl: res.url || url };
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, headers, signal: ctrl?.signal, cache: 'no-store' });
    const out = { status: res.status, get: headerGetter(res.headers), finalUrl: res.url || url };
    // No descargar nada más: si el servidor ignoró el Range estaría enviando el archivo entero
    try { ctrl?.abort(); } catch (_) {}
    return out;
  } finally {
    clearTimeout(timer);
  }
}

function accessError(status) {
  if (status === 401 || status === 403) return new Error(`El servidor deniega el acceso (HTTP ${status}). El enlace necesita permiso o ha caducado.`);
  if (status === 404) return new Error('El archivo no existe en esa dirección (HTTP 404)');
  return new Error(`El servidor respondió con un error (HTTP ${status})`);
}

/**
 * Duración, dimensiones y miniatura con un <video> que solo lee los metadatos del servidor.
 * Es opcional: si el formato no lo entiende el navegador (p. ej. algunos MKV) se sube igual.
 */
function loadVideoMeta(url, withThumb = true) {
  return new Promise((resolve) => {
    const empty = { duration: 0, width: 0, height: 0, thumb: null };
    if (typeof document === 'undefined') return resolve(empty);
    const video = document.createElement('video');
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { video.removeAttribute('src'); video.load(); } catch (_) {}
      resolve(r);
    };
    const timer = setTimeout(() => finish(empty), META_TIMEOUT_MS);
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    if (withThumb) video.crossOrigin = 'anonymous';
    video.onerror = () => finish(empty);
    video.onloadedmetadata = () => {
      const base = { duration: Math.round(video.duration || 0) || 0, width: video.videoWidth || 0, height: video.videoHeight || 0, thumb: null };
      if (!withThumb || !base.duration) return finish(base);
      video.onseeked = () => {
        try {
          const w = 320;
          const h = base.width && base.height ? Math.round(w * base.height / base.width) : 180;
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          canvas.getContext('2d').drawImage(video, 0, 0, w, h);
          canvas.toBlob((blob) => {
            finish({ ...base, thumb: blob && blob.size > 500 ? new File([blob], 'thumb.jpg', { type: 'image/jpeg' }) : null });
          }, 'image/jpeg', 0.8);
        } catch (_) { finish(base); }
      };
      try { video.currentTime = Math.min(30, base.duration * 0.1); } catch (_) { finish(base); }
    };
    video.src = url;
  });
}

async function probeMeta(url) {
  const withThumb = await loadVideoMeta(url, true);
  if (withThumb.duration) return withThumb;
  // Sin permiso CORS para la miniatura: al menos duración y tamaño de imagen
  return loadVideoMeta(url, false);
}

/**
 * Analiza el enlace y devuelve { file: RemoteFile, info } listo para el formulario de subida.
 */
export async function resolveDirectUrl(rawUrl) {
  const url = parseDirectUrl(rawUrl);
  // http:// desde la web https: se intenta; si el navegador lo bloquea se explica cómo permitirlo.

  let res;
  try {
    res = await probeRequest(url, 'GET');
  } catch (err) {
    if (!isNativeAndroid()) {
      throw networkErrorFor(url, 'El servidor no deja leer el archivo desde esta web (CORS). Prueba desde la APK o permite este dominio en el servidor.', 'El enlace');
    }
    throw new Error(`No se pudo conectar con el servidor: ${err?.message || err}`);
  }
  if (res.status >= 400) throw accessError(res.status);

  const contentType = res.get('content-type').toLowerCase();
  if (/text\/html|application\/xhtml|application\/json/.test(contentType)) {
    throw new Error('Ese enlace abre una página web, no el archivo. Usa el enlace de descarga directa del vídeo (YouTube, Mega o la página de compartir de Drive no sirven).');
  }
  if (res.status !== 206) {
    throw new Error('El servidor no admite descargas parciales (Range), así que no se puede subir sin descargarlo entero en este equipo.');
  }

  let size = sizeFromContentRange(res.get('content-range'));
  if (!size) {
    // En la web, Content-Range a veces no está expuesto por CORS; Content-Length del HEAD sí lo está
    try {
      const head = await probeRequest(res.finalUrl || url, 'HEAD');
      if (head.status < 400) size = Number(head.get('content-length')) || 0;
    } catch (_) {}
  }
  if (!size) throw new Error('El servidor no indica el tamaño del archivo; no se puede preparar la subida a Telegram.');

  const finalUrl = res.finalUrl || url;
  let name = cleanName(nameFromDisposition(res.get('content-disposition')) || nameFromUrl(finalUrl) || nameFromUrl(url));
  const typeExt = Object.entries(MIME_BY_EXT).find(([, mime]) => mime === contentType.split(';')[0].trim())?.[0];
  if (!name) name = `video.${typeExt || 'mkv'}`;
  else if (!/\.[a-z0-9]{2,5}$/i.test(name)) name = `${name}.${typeExt || 'mkv'}`;
  const ext = (name.match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase();
  const type = /^video\//.test(contentType) ? contentType.split(';')[0].trim() : (MIME_BY_EXT[ext] || 'video/x-matroska');

  let metaPromise = null;
  const file = new RemoteFile({
    url: finalUrl,
    size,
    name,
    type,
    origin: 'url',
    probeInfo: {
      // Se calcula una sola vez, en el momento de enviar el vídeo
      probe: () => (metaPromise = metaPromise || probeMeta(finalUrl)),
    },
  });

  // Se guarda el enlace pegado (no el redirigido, que puede caducar) para retomar en otro equipo
  file.resumeSource = { kind: 'url', url };

  let host = '';
  try { host = new URL(finalUrl).host; } catch (_) {}
  return { file, info: { url: finalUrl, host, size, name, type } };
}
