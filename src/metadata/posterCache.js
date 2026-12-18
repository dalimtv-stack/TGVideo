// src/metadata/posterCache.js
// Gestor de caché de portadas en IndexedDB con compresión WebP, redimensionado a 480px y política LRU.
// Portadas de deportes: las "tgart:" se guardan en sports/sportsArtStore.js (IndexedDB propio) y aquí
// se precargan y se sirven igual que las de películas; las https externas (TheSportsDB…) usan esta
// misma caché. Si la web de la imagen no permite CORS: en el APK se descarga con CapacitorHttp y en
// la versión web con la función propia de Vercel /api/poster-image. Las portadas de deportes cuentan
// en el uso, el límite de MB, «Optimizar» y «Vaciar caché» de Ajustes.
//
// v0.9.93 — fuga de memoria: cada vez que una portada salía de las 60 en RAM y se volvía a leer de
// IndexedDB se creaba un blob: NUEVO con URL.createObjectURL y el anterior nunca se liberaba. Al recorrer
// un catálogo de ~1000 títulos varias veces, esa memoria crecía sin límite (en teles de 1,7 GB ayuda a que
// Android cierre la app). Ahora cada portada tiene como mucho UN blob: (blobUrlFor), que se reutiliza, y
// se libera al borrar esa portada o vaciar la caché. No se revoca nada que pueda estar pintado.
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { createKV } from '../core/kv.js';
import { getCacheMaxMb } from '../settings/global.js';
import { getDevicePosterSize, getDevicePosterQuality, DEFAULT_POSTER_SIZE, DEFAULT_POSTER_QUALITY } from '../settings/device.js';
import {
  resolveArtImage, peekArtImage, warmArtImages,
  artImageEntries, deleteArtImage, clearArtImages, pruneArtImages,
} from '../sports/sportsArtStore.js';

const posterKV = createKV('tgvideo_posters', 'posters');
export const MAX_MEMORY_POSTERS = 60;
export const memoryCache = new Map();
const inFlight = new Set();
const blobUrls = new Map();   // url de la portada -> único blob: creado para ella (v0.9.93)

/** blob: de una portada guardada; reutiliza el ya creado en vez de crear uno nuevo en cada lectura. */
function blobUrlFor(url, blob) {
  if (!blob) return null;
  const prev = blobUrls.get(url);
  if (prev) return prev;
  const u = URL.createObjectURL(blob);
  blobUrls.set(url, u);
  return u;
}

/** Libera el blob: de una portada que ya no existe en la caché. */
function dropBlobUrl(url) {
  const u = blobUrls.get(url);
  if (!u) return;
  blobUrls.delete(url);
  try { URL.revokeObjectURL(u); } catch (_) { /* ya liberado */ }
}
let quotaTimer = null;

/**
 * Inserta o actualiza una carátula en la caché RAM limitándola a un máximo estricto
 * de elementos (LRU) para evitar que el recolector de basura de Android congele la navegación.
 */
function setMemoryPoster(url, src) {
  if (!url || !src) return;
  if (memoryCache.has(url)) {
    memoryCache.delete(url);
  } else if (memoryCache.size >= MAX_MEMORY_POSTERS) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
  }
  memoryCache.set(url, src);
}

/**
 * Optimiza y redimensiona la imagen a un lado mayor de 480px (ideal para tarjetas de TV de 140-180px).
 * Produce WebP comprimido (~0.72, 15-20 KB) o JPEG como fallback.
 */
export async function optimizeImageTo800px(blob, maxEdge = getDevicePosterSize(), quality = getDevicePosterQuality()) {
  if (!blob || !blob.size) return null;

  let bmp = null;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    try {
      const url = URL.createObjectURL(blob);
      bmp = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = url;
      });
      try { URL.revokeObjectURL(url); } catch (_) {}
    } catch {
      return null;
    }
  }

  const srcW = bmp.width || bmp.naturalWidth || 0;
  const srcH = bmp.height || bmp.naturalHeight || 0;
  if (!srcW || !srcH) {
    try { bmp.close?.(); } catch (_) {}
    return null;
  }

  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));

  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.drawImage(bmp, 0, 0, w, h);
  try { bmp.close?.(); } catch (_) {}

  // Intentar WebP primero con calidad 0.72; fallback a JPEG si no estuviese disponible
  let dataUrl = null;
  try {
    const webpUrl = cv.toDataURL('image/webp', quality);
    if (webpUrl && webpUrl.startsWith('data:image/webp')) {
      dataUrl = webpUrl;
    }
  } catch (_) {}

  if (!dataUrl) {
    try {
      dataUrl = cv.toDataURL('image/jpeg', Math.min(0.78, quality));
    } catch (_) {}
  }

  cv.width = 0;
  cv.height = 0;
  return dataUrl;
}

if (typeof window !== 'undefined') window.addEventListener('tgvideo:art-image-saved', () => scheduleQuotaCheck());

const isArtUrl = (u) => typeof u === 'string' && u.startsWith('tgart:');

/**
 * Fuente local ya disponible para una portada ('' si aún no está en memoria). Sirve para pintar las
 * tarjetas con la imagen desde el primer momento, también las portadas de deportes "tgart:".
 */
export function cachedPosterSrc(url) {
  if (!url || typeof url !== 'string') return '';
  return memoryCache.get(url) || (isArtUrl(url) ? peekArtImage(url) : '');
}

function scheduleQuotaCheck() {
  clearTimeout(quotaTimer);
  quotaTimer = setTimeout(() => {
    const maxBytes = (getCacheMaxMb() || 100) * 1024 * 1024;
    enforceQuota(0, maxBytes).catch(() => {});
  }, 4000);
}

/**
 * Precarga en memoria las carátulas cacheadas en IndexedDB para los títulos prioritarios.
 * Se limita a MAX_MEMORY_POSTERS para no sobrecargar el montículo de memoria en TV.
 */
const MAX_ART_PREWARM = 400; // portadas de deportes guardadas (data URL WebP de ~20 KB cada una)

export async function prewarmPosterCache(titles = []) {
  const urls = [];
  const artUrls = new Set();
  const add = (u) => {
    if (!u || typeof u !== 'string') return;
    if (isArtUrl(u)) { if (artUrls.size < MAX_ART_PREWARM) artUrls.add(u); return; }
    if (urls.length < MAX_MEMORY_POSTERS && !memoryCache.has(u) && !urls.includes(u)) urls.push(u);
  };
  for (const t of titles) {
    add(t.metadata?.poster);
    for (const f of (t.archivos || [])) add(f.metadata?.poster);
  }

  // Deportes: todas las portadas tgart: guardadas en este equipo, sin gastar el cupo de 60 de la RAM
  const artWarm = artUrls.size ? warmArtImages([...artUrls]).catch(() => 0) : null;
  if (!urls.length) { await artWarm; return; }

  await Promise.all(urls.map(async (url) => {
    try {
      const item = await posterKV.get(url);
      if (item) {
        const src = item.dataUrl || blobUrlFor(url, item.blob);
        if (src) setMemoryPoster(url, src);
      }
    } catch (_) {}
  }));
  await artWarm;
}

/**
 * Obtiene la URL local de la carátula si ya está en caché, o descarga y almacena.
 */
export async function getCachedPosterUrl(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) return url;
  if (memoryCache.has(url)) {
    const src = memoryCache.get(url);
    setMemoryPoster(url, src);
    return src;
  }

  try {
    const item = await posterKV.get(url);
    if (item) {
      const src = item.dataUrl || blobUrlFor(url, item.blob);
      if (src) {
        posterKV.set(url, { ...item, lastUsed: Date.now() }).catch(() => {});
        setMemoryPoster(url, src);
        return src;
      }
    }
  } catch (err) {
    console.warn('[posterCache] Error leyendo caché', err);
  }

  cachePosterInBackground(url).catch(() => {});
  return url;
}

/**
 * Carga una carátula en un elemento <img> de manera segura, usando la caché
 * o descargándola de la red con fallback garantizado.
 */
const BLANK_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * Portadas de deportes guardadas en Telegram ("tgart:<clave>@<ts>", sports/sportsArtStore.js):
 * se muestran desde este equipo o se descargan una vez de Telegram y quedan guardadas.
 */
function loadArtPoster(img, url) {
  const cached = memoryCache.get(url) || peekArtImage(url);
  if (cached) { if (img.src !== cached) img.src = cached; return; }
  img.onerror = null;
  if (!img.src || !img.src.startsWith('data:')) img.src = BLANK_GIF; // evita el icono de imagen rota mientras llega
  img.dataset.artUrl = url;
  resolveArtImage(url).then((dataUrl) => {
    if (!dataUrl) { if (img.dataset.artUrl === url && img.src === BLANK_GIF) img.remove(); return; }
    setMemoryPoster(url, dataUrl);
    if (img.isConnected && img.dataset.artUrl === url) img.src = dataUrl;
  }).catch(() => {});
}

export function loadPoster(img, url) {
  if (img && typeof url === 'string' && url.startsWith('tgart:')) { loadArtPoster(img, url); return; }
  if (img && typeof url === 'string' && url.startsWith('data:')) { if (img.src !== url) img.src = url; return; }
  if (!img || !url || typeof url !== 'string' || !url.startsWith('http')) return;

  const targetUrl = url;

  const setupErrorHandler = () => {
    img.onerror = () => {
      if (img.src !== targetUrl) {
        img.src = targetUrl;
      } else {
        img.remove();
      }
    };
  };

  setupErrorHandler();

  // 1. Si ya está en la memoria activa (DataURL o BlobURL), refrescar LRU y aplicar inmediatamente
  if (memoryCache.has(targetUrl)) {
    const cached = memoryCache.get(targetUrl);
    setMemoryPoster(targetUrl, cached);
    if (img.src !== cached) img.src = cached;
    return;
  }

  // 2. Establecer la URL directa de inmediato si la imagen aún no tiene fuente asignada
  if (!img.src || img.src === window.location.href) {
    img.src = targetUrl;
  }

  // 3. Consultar IndexedDB en segundo plano
  posterKV.get(targetUrl).then(async (item) => {
    if (!item) {
      cachePosterInBackground(targetUrl).catch(() => {});
      return;
    }

    let localUrl = item.dataUrl || blobUrlFor(targetUrl, item.blob);
    if (localUrl) {
      setMemoryPoster(targetUrl, localUrl);
      if (img.isConnected && img.src !== localUrl) {
        setupErrorHandler();
        img.src = localUrl;
      }
      posterKV.set(targetUrl, { ...item, lastUsed: Date.now() }).catch(() => {});
    } else {
      cachePosterInBackground(targetUrl).catch(() => {});
    }
  }).catch(() => {
    if (img.isConnected && (!img.src || img.src === window.location.href)) {
      img.src = targetUrl;
    }
  });
}

function headerOf(headers, name) {
  if (!headers) return '';
  const k = Object.keys(headers).find(h => h.toLowerCase() === name);
  return k ? String(headers[k] || '') : '';
}

/**
 * Descarga una imagen externa. Primero fetch (CORS); si la web no lo permite y estamos en el APK,
 * con CapacitorHttp (nativo, sin CORS). Así también se guardan en local las portadas de
 * TheSportsDB y de enlaces puestos a mano. null si no se puede.
 */
export async function fetchPosterBlob(url) {
  try {
    const res = await fetch(url, { mode: 'cors' });
    if (res.ok) {
      const blob = await res.blob();
      if (blob?.size) return blob;
    }
  } catch (_) {}
  let native = false;
  try { native = Capacitor.isNativePlatform?.() && Capacitor.getPlatform?.() === 'android'; } catch (_) {}
  if (!native) return fetchViaOwnProxy(url);
  if (!CapacitorHttp?.request) return null;
  try {
    const r = await CapacitorHttp.request({ method: 'GET', url, responseType: 'blob', connectTimeout: 15000, readTimeout: 20000 });
    if (!r || r.status >= 400 || typeof r.data !== 'string' || !r.data) return null;
    const type = headerOf(r.headers, 'content-type').split(';')[0] || 'image/jpeg';
    if (!/^image\//i.test(type) && !/octet-stream/i.test(type)) return null;
    const bin = atob(r.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.length ? new Blob([bytes], { type: /^image\//i.test(type) ? type : 'image/jpeg' }) : null;
  } catch (_) {
    return null;
  }
}

/** Versión web: la imagen la descarga la función de Vercel /api/poster-image (sin CORS). */
async function fetchViaOwnProxy(url) {
  if (typeof window === 'undefined' || !/^https?:$/.test(window.location?.protocol || '')) return null;
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 20000) : null;
  try {
    const res = await fetch(`/api/poster-image?url=${encodeURIComponent(url)}`, { credentials: 'omit', signal: ctl?.signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    return blob?.size && /^image\//i.test(blob.type || '') ? blob : null;
  } catch (_) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function cachePosterInBackground(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) return null;
  if (memoryCache.has(url) || inFlight.has(url)) return memoryCache.get(url) || null;

  inFlight.add(url);
  try {
    const blob = await fetchPosterBlob(url);
    if (!blob) return null;

    // Redimensionar al tamaño y calidad configurados para este dispositivo (por defecto 480px y 0.72)
    const targetEdge = getDevicePosterSize();
    const targetQuality = getDevicePosterQuality();
    const dataUrl = await optimizeImageTo800px(blob, targetEdge, targetQuality);
    if (!dataUrl) return null;

    const approxSize = Math.round(dataUrl.length * 0.75);
    setMemoryPoster(url, dataUrl);

    const record = { url, dataUrl, size: approxSize, lastUsed: Date.now(), createdAt: Date.now() };
    await posterKV.set(url, record);
    scheduleQuotaCheck();
    return dataUrl;
  } catch (err) {
    return null;
  } finally {
    inFlight.delete(url);
  }
}

async function enforceQuota(newBytes, maxBytes) {
  try {
    const posters = (await posterKV.entries()).map(([k, v]) => ({ k, size: v?.size || 0, at: v?.lastUsed || v?.createdAt || 0, art: false }));
    const arts = (await artImageEntries().catch(() => [])).map(([k, v]) => ({ k, size: v.size, at: v.lastUsed, art: true }));
    const entries = posters.concat(arts);
    let totalBytes = entries.reduce((acc, e) => acc + e.size, 0);
    if (totalBytes + newBytes <= maxBytes) return;

    entries.sort((a, b) => a.at - b.at);

    for (const e of entries) {
      if (totalBytes + newBytes <= maxBytes) break;
      if (e.art) await deleteArtImage(e.k);
      else await posterKV.del(e.k);
      memoryCache.delete(e.k);
      dropBlobUrl(e.k);
      totalBytes -= e.size;
    }
  } catch (err) {
    console.warn('[posterCache] Error al aplicar cuota LRU', err);
  }
}

export async function getPosterCacheStats() {
  try {
    const entries = await posterKV.entries();
    const arts = await artImageEntries().catch(() => []);
    const count = entries.length + arts.length;
    const bytes = entries.reduce((acc, [, item]) => acc + (item?.size || 0), 0)
      + arts.reduce((acc, [, v]) => acc + (v.size || 0), 0);
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    const maxMb = getCacheMaxMb() || 100;
    return { count, bytes, mb, maxMb };
  } catch (err) {
    return { count: 0, bytes: 0, mb: '0.0', maxMb: getCacheMaxMb() || 100 };
  }
}

export async function optimizePosterCache(activeUrls = []) {
  try {
    const entries = await posterKV.entries();
    const activeSet = new Set(activeUrls.filter(Boolean));
    let deleted = 0, freedBytes = 0;

    if (activeSet.size > 0) {
      for (const [key, item] of entries) {
        if (!activeSet.has(key)) {
          await posterKV.del(key);
          memoryCache.delete(key);
          dropBlobUrl(key);
          deleted++;
          freedBytes += (item?.size || 0);
        }
      }
    }

    // Deportes: fuera las imágenes de portadas cambiadas o quitadas
    const art = await pruneArtImages([...activeSet]).catch(() => ({ deleted: 0, freedBytes: 0 }));
    deleted += art.deleted;
    freedBytes += art.freedBytes;

    const maxBytes = (getCacheMaxMb() || 100) * 1024 * 1024;
    await enforceQuota(0, maxBytes);
    const freedMb = (freedBytes / (1024 * 1024)).toFixed(1);
    return { deleted, freedBytes, freedMb };
  } catch (err) {
    return { deleted: 0, freedBytes: 0, freedMb: '0.0' };
  }
}

export async function clearPosterCache() {
  try {
    memoryCache.clear();
    for (const k of [...blobUrls.keys()]) dropBlobUrl(k);
    await posterKV.clear();
    await clearArtImages(); // portadas de deportes: se vuelven a bajar de Telegram al verlas
    return true;
  } catch (err) {
    return false;
  }
}
