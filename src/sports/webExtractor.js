// src/sports/webExtractor.js
// Extractor de señales de vídeo (.m3u8 HLS, MP4 o reproductores embebidos)
// desde páginas web de clubes deportivos, federaciones y plataformas de categorías inferiores.
import { CapacitorHttp } from '@capacitor/core';
import { isAdUrl, scorePlayerIframe } from './adShield.js';

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const memoryCache = new Map();

function cleanUrl(raw, base) {
  if (!raw) return null;
  let str = String(raw).replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
  str = str.replace(/^["']+|["']+$/g, '');
  try {
    return new URL(str, base).href;
  } catch (_) {
    return null;
  }
}

export function parseYouTubeId(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split(/[?#]/)[0];
    if (u.hostname.includes('youtube.com')) {
      if (u.pathname.startsWith('/live/')) return u.pathname.split('/live/')[1].split(/[?#]/)[0];
      if (u.pathname.startsWith('/embed/')) return u.pathname.split('/embed/')[1].split(/[?#]/)[0];
      return u.searchParams.get('v');
    }
  } catch (_) {}
  return null;
}

export function parseTwitchChannel(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('twitch.tv')) {
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length && !['directory', 'videos', 'p'].includes(parts[0])) return parts[0];
    }
  } catch (_) {}
  return null;
}

/**
 * Descarga el contenido HTML de una URL externa.
 * - APK: usa CapacitorHttp nativo (sin restricciones CORS).
 * - Web: usa fetch con fallback a proxies CORS públicos.
 */
export async function fetchPageHtml(url, timeoutMs = 8000) {
  const cached = memoryCache.get(url);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.html;

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = setTimeout(() => controller?.abort(), timeoutMs);

  const defaultHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
  };

  try {
    if (isNativeAndroid() && CapacitorHttp?.get) {
      const res = await CapacitorHttp.get({
        url,
        headers: defaultHeaders,
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
      });
      clearTimeout(timeoutId);
      const data = typeof res.data === 'string' ? res.data : (res.data ? JSON.stringify(res.data) : '');
      if (data) memoryCache.set(url, { at: Date.now(), html: data });
      return data;
    }

    // Modo Web: primero directo; si falla (CORS, 403…) se prueban proxies, cada intento con su propio tiempo
    const tryFetch = async (target, ms) => {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const t = setTimeout(() => ctl?.abort(), ms);
      try {
        const res = await fetch(target, { signal: ctl?.signal, credentials: 'omit' });
        if (!res.ok) return '';
        const txt = await res.text();
        return txt && txt.length > 50 ? txt : '';
      } catch (_) {
        return '';
      } finally {
        clearTimeout(t);
      }
    };
    let html = await tryFetch(url, Math.min(timeoutMs, 5000));
    if (!html) {
      const proxies = [
        `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
        `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
        `https://corsproxy.io/?url=${encodeURIComponent(url)}`,
      ];
      for (const proxyUrl of proxies) {
        html = await tryFetch(proxyUrl, timeoutMs);
        if (html) break;
      }
    }

    clearTimeout(timeoutId);
    if (html) memoryCache.set(url, { at: Date.now(), html });
    return html;
  } catch (err) {
    clearTimeout(timeoutId);
    return '';
  }
}

/**
 * Escanea un texto HTML en busca de streams directos, etiquetas <video>,
 * configuraciones de reproductores (Clappr, JWPlayer, VideoJS, etc.) e iframes.
 */
export function extractStreamsFromHtml(html, pageUrl) {
  if (!html || typeof html !== 'string') return { streams: [], iframes: [] };

  const streams = [];
  const iframes = [];
  const seen = new Set();

  function addStream(rawUrl, kind, mime, label) {
    const clean = cleanUrl(rawUrl, pageUrl);
    if (!clean || seen.has(clean)) return;
    // Evitar segmentos .ts o imágenes .m3u8 falsas
    if (clean.includes('.ts?') || clean.endsWith('.ts')) return;
    seen.add(clean);
    let host = '';
    try { host = new URL(clean).hostname.replace(/^www\./i, ''); } catch (_) {}
    streams.push({ url: clean, kind, mime, label, host, playable: true, sourceUrl: pageUrl });
  }

  // 1. Directos HLS (.m3u8) absolutos en texto o etiquetas
  const m3u8Re = /https?:\/\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/gi;
  let m;
  while ((m = m3u8Re.exec(html))) {
    addStream(m[0], 'hls', 'application/x-mpegURL', 'Directo HLS (.m3u8)');
  }

  // 2. Directos HLS escapados en bloques JSON (ej: https:\/\/servidor\/stream.m3u8)
  const escapedM3u8Re = /https?:\\\/\\\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/gi;
  while ((m = escapedM3u8Re.exec(html))) {
    addStream(m[0], 'hls', 'application/x-mpegURL', 'Directo HLS (.m3u8)');
  }

  // 3. Atributos y configuraciones JavaScript (file: "...", source: "...", src: "...")
  const jsConfigHlsRe = /(?:src|file|source|url|hls|stream|manifest|playlist|contentUrl)\s*[:=]\s*["']([^"'\s<>]+\.m3u8(?:\?[^"'\s<>]*)?)["']/gi;
  while ((m = jsConfigHlsRe.exec(html))) {
    addStream(m[1], 'hls', 'application/x-mpegURL', 'Directo HLS (.m3u8)');
  }

  // 4. Archivos de vídeo directos (.mp4, .webm, .mkv, .mov)
  const mp4Re = /(?:src|file|source|url)\s*[:=]\s*["']([^"'\s<>]+\.(?:mp4|webm|mkv|mov)(?:\?[^"'\s<>]*)?)["']/gi;
  while ((m = mp4Re.exec(html))) {
    addStream(m[1], 'file', 'video/mp4', 'Vídeo directo (.mp4)');
  }

  // 5. Detección de emisiones de YouTube en el contenido
  const ytMatch = html.match(/https?:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/|live\/)|youtu\.be\/)[\w-]{11}/gi);
  if (ytMatch) {
    for (const u of ytMatch) {
      const id = parseYouTubeId(u);
      if (id) {
        addStream(`https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1`, 'iframe', 'iframe', 'YouTube Directo');
      }
    }
  }

  // 6. Detección de canales de Twitch
  const twitchMatch = html.match(/https?:\/\/(?:www\.)?twitch\.tv\/([a-zA-Z0-9_]{3,30})/gi);
  if (twitchMatch) {
    for (const u of twitchMatch) {
      const channel = parseTwitchChannel(u);
      if (channel) {
        addStream(`https://player.twitch.tv/?channel=${channel}&parent=${typeof window !== 'undefined' ? window.location.hostname || 'localhost' : 'localhost'}&autoplay=true`, 'iframe', 'iframe', 'Twitch Directo');
      }
    }
  }

  // 7. Etiquetas <iframe> (reproductores embebidos de federaciones, RFEF, Webdirecto, etc.)
  // Se descartan iframes de publicidad y se ordenan por probabilidad de ser el reproductor.
  const iframeRe = /<iframe\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)>/gi;
  const scored = [];
  while ((m = iframeRe.exec(html))) {
    const rawSrc = cleanUrl(m[2], pageUrl);
    if (!rawSrc || seen.has(rawSrc) || isAdUrl(rawSrc)) continue;
    const score = scorePlayerIframe(rawSrc, `${m[1]} ${m[3]}`);
    if (score < 0) continue;
    scored.push({ rawSrc, score });
  }
  scored.sort((a, b) => b.score - a.score);
  for (const { rawSrc } of scored) {
    if (seen.has(rawSrc)) continue;
    const ytId = parseYouTubeId(rawSrc);
    if (ytId) {
      addStream(`https://www.youtube-nocookie.com/embed/${ytId}?autoplay=1&playsinline=1`, 'iframe', 'iframe', 'YouTube Directo');
    } else {
      seen.add(rawSrc);
      iframes.push(rawSrc);
    }
  }

  return { streams, iframes };
}

/**
 * Extrae todas las señales de vídeo posibles de una página web.
 * Si no encuentra un stream directo en la página principal, busca dentro de los <iframe>
 * que contengan el reproductor de la web.
 */
export async function extractVideoFromWeb(webUrl, { depth = 1 } = {}) {
  if (!webUrl || typeof webUrl !== 'string' || !/^https?:\/\//i.test(webUrl)) return [];

  const html = await fetchPageHtml(webUrl);
  if (!html) return [];

  const { streams, iframes } = extractStreamsFromHtml(html, webUrl);

  // Si ya se hallaron streams directos HLS/MP4, devolverlos (los .m3u8 primero)
  if (streams.length > 0) {
    return streams.sort((a, b) => (a.kind === 'hls' ? -1 : 1));
  }

  // Si no hay stream directo pero hay iframes y tenemos profundidad restante, inspeccionarlos
  if (iframes.length > 0 && depth > 0) {
    const framesToCheck = iframes.slice(0, 2);
    for (const frameUrl of framesToCheck) {
      try {
        const frameHtml = await fetchPageHtml(frameUrl, 6000);
        if (!frameHtml) continue;
        const inner = extractStreamsFromHtml(frameHtml, frameUrl);
        if (inner.streams.length > 0) {
          return inner.streams.sort((a, b) => (a.kind === 'hls' ? -1 : 1));
        }
      } catch (_) {}
    }

    // Si los iframes no revelaron un .m3u8 desnudo pero parecen reproductores, ofrecer el iframe
    const bestIframe = iframes[0];
    let host = '';
    try { host = new URL(bestIframe).hostname.replace(/^www\./i, ''); } catch (_) {}
    return [{
      url: bestIframe,
      kind: 'iframe',
      mime: 'iframe',
      label: 'Reproductor web embebido',
      host,
      playable: true,
      sourceUrl: webUrl,
    }];
  }

  return [];
}
