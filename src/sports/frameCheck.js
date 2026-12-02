// src/sports/frameCheck.js
// ¿Se puede mostrar esta web dentro de un <iframe>? Muchas webs de deportes lo prohíben con
// X-Frame-Options / CSP frame-ancestors: dentro de TGVideo se veía la pantalla vacía, sin aviso.
// También resuelve los acortadores (cutt.ly, bit.ly…), que a su vez prohíben el iframe.
// - APK: cabeceras leídas con CapacitorHttp (sin CORS).
// - Web: función de Vercel /api/frame-check.
// Devuelve { finalUrl, blocked: true|false|null, reason }. null = no se pudo comprobar.
import { CapacitorHttp } from '@capacitor/core';

const cache = new Map();
const TTL_MS = 5 * 60 * 1000;

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

function headerOf(headers, name) {
  if (!headers) return '';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const v = key ? headers[key] : '';
  return Array.isArray(v) ? v.join(', ') : String(v || '');
}

function blockedReason(get) {
  const xfo = get('x-frame-options').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin')) return `X-Frame-Options: ${xfo}`;
  const m = get('content-security-policy').match(/frame-ancestors([^;]*)/i);
  if (m && !/\*/.test(m[1])) return `frame-ancestors${m[1]}`;
  return '';
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

async function checkNative(url) {
  const res = await CapacitorHttp.get({
    url,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
    },
    connectTimeout: 6000,
    readTimeout: 6000,
  });
  const reason = blockedReason((n) => headerOf(res?.headers, n));
  return { finalUrl: res?.url || url, blocked: Boolean(reason), reason };
}

async function checkWeb(url) {
  const r = await fetch(`/api/frame-check?url=${encodeURIComponent(url)}`, { credentials: 'omit' });
  if (!r.ok) return null;
  const ct = r.headers.get('content-type') || '';
  if (!ct.includes('json')) return null; // sin la función (p. ej. en local) llega el index.html
  const j = await r.json();
  return { finalUrl: j.finalUrl || url, blocked: typeof j.blocked === 'boolean' ? j.blocked : null, reason: j.reason || '' };
}

export async function checkFrameable(url, timeoutMs = 6000) {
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
