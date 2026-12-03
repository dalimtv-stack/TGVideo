// src/sports/frameCheck.js
// ¿Se puede mostrar esta web dentro de un <iframe>? Muchas webs de deportes lo prohíben con
// X-Frame-Options / CSP frame-ancestors: dentro de TGVideo se veía la pantalla vacía, sin aviso.
// También resuelve los acortadores (cutt.ly, bit.ly…), incluidos los que redirigen con una página
// intermedia (meta refresh / location en JavaScript), que a su vez pueden prohibir el iframe.
// - APK: cabeceras leídas con CapacitorHttp (sin CORS).
// - Web: función de Vercel /api/frame-check.
// Devuelve { finalUrl, blocked: true|false|null, reason }. null = no se pudo comprobar (no se bloquea).
// Una respuesta de error (403/503: desafío anti-bots, etc.) NO cuenta como bloqueo: esas páginas llevan
// sus propias cabeceras X-Frame-Options y antes provocaban falsos "no permite verse dentro de TGVideo".
import { CapacitorHttp } from '@capacitor/core';

const cache = new Map();
const TTL_MS = 5 * 60 * 1000;
const MAX_HOPS = 4;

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

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

async function checkNative(url) {
  const origin = window.location.origin;
  let current = url;
  let last = null;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const res = await CapacitorHttp.get({
      url: current,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      connectTimeout: 6000,
      readTimeout: 6000,
    });
    last = res;
    const finalUrl = res?.url || current;
    const next = res?.status >= 200 && res?.status < 300 && typeof res?.data === 'string' ? nextHop(res.data, finalUrl) : '';
    if (!next) {
      if (!res || res.status >= 400) return { finalUrl, blocked: null, reason: '' };
      const reason = blockedReason((n) => headerOf(res.headers, n), origin);
      return { finalUrl, blocked: Boolean(reason), reason };
    }
    current = next;
  }
  return { finalUrl: last?.url || current, blocked: null, reason: '' };
}

async function checkWeb(url) {
  const r = await fetch(`/api/frame-check?url=${encodeURIComponent(url)}&origin=${encodeURIComponent(window.location.origin)}`, { credentials: 'omit' });
  if (!r.ok) return null;
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) return null; // sin la función (p. ej. en local) llega el index.html
  const j = await r.json();
  return { finalUrl: j.finalUrl || url, blocked: typeof j.blocked === 'boolean' ? j.blocked : null, reason: j.reason || '' };
}

export async function checkFrameable(url, timeoutMs = 7000) {
  if (!url || !/^https?:\/\//i.test(url)) return { finalUrl: url, blocked: null, reason: '' };
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value = null;
  try {
    value = await withTimeout(isNativeAndroid() && CapacitorHttp?.get ? checkNative(url) : checkWeb(url), timeoutMs);
  } catch (_) {}
  if (!value) value = { finalUrl: url, blocked: null, reason: '' };
  cache.set(url, { at: Date.now(), value });
  return value;
}
