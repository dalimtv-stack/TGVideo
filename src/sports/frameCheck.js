// src/sports/frameCheck.js
// Comprobación rápida de un enlace antes de abrirlo (probeLink):
//  - Resuelve los acortadores (cutt.ly, bit.ly…), incluidos los que redirigen con una página intermedia
//    (meta refresh / location en JavaScript). La web final es la que hay que cargar: el visor nativo y el
//    detector de señal bloquean los saltos automáticos a otro dominio, así que con la dirección del
//    acortador se quedaban en negro.
//  - Dice QUÉ es: directo HLS (.m3u8 o #EXTM3U), vídeo, página web u otra cosa (Content-Type).
//  - En páginas web, si hay indicios de reproductor (<video>, hls.js, JW Player, .m3u8…) o iframes.
//    Sin indicios no merece la pena esperar al detector de señal: se abre la web directamente.
//  - ¿Se puede mostrar dentro de un <iframe>? (X-Frame-Options / CSP frame-ancestors).
// - APK: CapacitorHttp (sin CORS), HEAD primero para no descargar vídeos enteros.
// - Web: función de Vercel /api/frame-check.
// Devuelve { finalUrl, blocked: true|false|null, reason, kind, contentType, hints }.
// blocked null = no se pudo comprobar. kind: 'hls' | 'video' | 'html' | 'unknown'.
// hints: { video: bool, iframe: bool } o null si no se pudo leer la página.
// Una respuesta de error (403/503: desafío anti-bots, etc.) NO cuenta como bloqueo.
import { CapacitorHttp } from '@capacitor/core';

const cache = new Map();
const TTL_MS = 5 * 60 * 1000;
const MAX_HOPS = 4;
const HINT_VIDEO_RE = /<video\b|jwplayer|clappr|videojs|video\.js|hls(?:\.min|\.light)?\.js|new\s+Hls\b|plyr|flowplayer|dplayer|\.m3u8|shaka-player|mpegts|flv\.js|bitmovin|theoplayer|fluidplayer|mediaelement|player\.js/i;
const HINT_IFRAME_RE = /<iframe\b/i;
const UA = 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

function headerOf(headers, name) {
  if (!headers) return '';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const v = key ? headers[key] : '';
  return Array.isArray(v) ? v.join(', ') : String(v || '');
}

// ¿Esta fuente de frame-ancestors admite a la app (origin)?
function sourceAllows(tok, origin) {
  const t = tok.trim().toLowerCase();
  if (!t || t === "'none'") return false;
  if (t === '*') return true;
  let o;
  try { o = new URL(origin); } catch (_) { return false; }
  if (t === 'https:' || t === 'http:') return t === o.protocol;
  if (t === "'self'") return false;
  const m = t.match(/^(?:(https?|capacitor|ionic):\/\/)?(\*\.)?([^/:*]+)(?::(\d+|\*))?/);
  if (!m) return false;
  if (m[1] && `${m[1]}:` !== o.protocol) return false;
  const host = o.hostname.toLowerCase();
  if (m[2]) return host.endsWith(`.${m[3]}`);
  return host === m[3];
}

function blockedReason(get, origin) {
  const xfo = get('x-frame-options').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin')) return `X-Frame-Options: ${xfo}`;
  const csp = get('content-security-policy');
  for (const m of csp.matchAll(/frame-ancestors([^;,]*)/gi)) {
    const toks = m[1].trim().split(/\s+/).filter(Boolean);
    if (!toks.some((t) => sourceAllows(t, origin))) return `frame-ancestors ${toks.join(' ')}`;
  }
  return '';
}

// Acortadores con página intermedia: siguiente salto (meta refresh o location en JavaScript)
function nextHop(html, base) {
  const s = String(html || '');
  if (!s || s.length >= 12000) return '';
  const m = s.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*\d+\s*;\s*url=\s*['"]?([^'">\s]+)/i)
    || s.match(/(?:window\.|top\.|self\.|document\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i)
    || s.match(/location\.(?:replace|assign)\(\s*["']([^"']+)["']/i);
  if (!m) return '';
  try {
    const u = new URL(m[1].replace(/&amp;/g, '&'), base).href;
    return /^https?:/i.test(u) && u !== base ? u : '';
  } catch (_) { return ''; }
}

/** Tipo de contenido a partir de la cabecera y del principio del cuerpo. */
export function kindFromResponse(contentType, body = '', url = '') {
  const ct = String(contentType || '').toLowerCase();
  const head = String(body || '').slice(0, 64).trimStart();
  if (head.startsWith('#EXTM3U') || /mpegurl/.test(ct)) return 'hls';
  if (/^video\//.test(ct) || /dash\+xml/.test(ct)) return 'video';
  if (/html|xhtml/.test(ct) || /^<(!doctype|html|head|body)/i.test(head)) return 'html';
  if (/\.m3u8(\?|$)/i.test(url)) return 'hls';
  return 'unknown';
}

export function htmlHints(html) {
  if (!html || typeof html !== 'string') return null;
  return { video: HINT_VIDEO_RE.test(html), iframe: HINT_IFRAME_RE.test(html) };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

async function nativeRequest(method, url, ms) {
  return CapacitorHttp.request({
    method,
    url,
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/vnd.apple.mpegurl,*/*;q=0.8' },
    connectTimeout: ms,
    readTimeout: ms,
    responseType: 'text',
  });
}

async function checkNative(url) {
  const origin = window.location.origin;
  let current = url;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    // 1. HEAD: sigue las redirecciones y dice el tipo sin descargar el cuerpo (un vídeo pesaría GB)
    let head = null;
    try { head = await nativeRequest('HEAD', current, 4000); } catch (_) {}
    const headUrl = head?.url || current;
    const headCt = headerOf(head?.headers, 'content-type');
    const headKind = head && head.status < 400 ? kindFromResponse(headCt, '', headUrl) : 'unknown';
    if (headKind === 'hls' || headKind === 'video') {
      return { finalUrl: headUrl, blocked: null, reason: '', kind: headKind, contentType: headCt, hints: null };
    }
    // 2. GET de la página (HTML o texto: un .m3u8 servido como text/plain también es pequeño)
    if (/octet-stream|^audio\//i.test(headCt)) {
      return { finalUrl: headUrl, blocked: null, reason: '', kind: 'unknown', contentType: headCt, hints: null };
    }
    const res = await nativeRequest('GET', headUrl, 6000);
    const finalUrl = res?.url || headUrl;
    const ct = headerOf(res?.headers, 'content-type');
    const body = typeof res?.data === 'string' ? res.data : '';
    const kind = kindFromResponse(ct, body, finalUrl);
    const next = res?.status >= 200 && res?.status < 300 && kind === 'html' ? nextHop(body, finalUrl) : '';
    if (next) { current = next; continue; }
    if (!res || res.status >= 400) return { finalUrl, blocked: null, reason: '', kind, contentType: ct, hints: kind === 'html' ? htmlHints(body) : null };
    const reason = blockedReason((n) => headerOf(res.headers, n), origin);
    return { finalUrl, blocked: Boolean(reason), reason, kind, contentType: ct, hints: kind === 'html' ? htmlHints(body) : null };
  }
  return { finalUrl: current, blocked: null, reason: '', kind: 'unknown', contentType: '', hints: null };
}

async function checkWeb(url) {
  const r = await fetch(`/api/frame-check?url=${encodeURIComponent(url)}&origin=${encodeURIComponent(window.location.origin)}`, { credentials: 'omit' });
  if (!r.ok) return null;
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) return null; // sin la función (p. ej. en local) llega el index.html
  const j = await r.json();
  return {
    finalUrl: j.finalUrl || url,
    blocked: typeof j.blocked === 'boolean' ? j.blocked : null,
    reason: j.reason || '',
    kind: j.kind || 'unknown',
    contentType: j.contentType || '',
    hints: j.hints && typeof j.hints === 'object' ? { video: Boolean(j.hints.video), iframe: Boolean(j.hints.iframe) } : null,
  };
}

/** Comprueba un enlace (ver cabecera del archivo). Resultado en caché 5 minutos. */
export async function probeLink(url, timeoutMs = 7000) {
  const empty = { finalUrl: url, blocked: null, reason: '', kind: 'unknown', contentType: '', hints: null };
  if (!url || !/^https?:\/\//i.test(url)) return empty;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value = null;
  try {
    value = await withTimeout(isNativeAndroid() && CapacitorHttp?.request ? checkNative(url) : checkWeb(url), timeoutMs);
  } catch (_) {}
  if (!value) value = empty;
  cache.set(url, { at: Date.now(), value });
  // La web final también queda comprobada (el reproductor la vuelve a pedir con esa dirección)
  if (value.finalUrl && value.finalUrl !== url) cache.set(value.finalUrl, { at: Date.now(), value });
  return value;
}

/** Compatibilidad: misma comprobación con el nombre antiguo. */
export const checkFrameable = probeLink;

/** Dirección final de un enlace (acortadores resueltos). Si no se puede comprobar, la misma. */
export async function resolveFinalUrl(url, timeoutMs = 6000) {
  const info = await probeLink(url, timeoutMs);
  return info?.finalUrl && /^https?:\/\//i.test(info.finalUrl) ? info.finalUrl : url;
}
