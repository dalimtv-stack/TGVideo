// api/guide-page.js  (función de Vercel)
// Descarga la página de una "Fuente Guía TV" (programación deportiva) para la versión web, cuando
// la web no envía cabeceras CORS y el navegador no deja leerla desde la app (Marca, Where's the
// Match…). Solo devuelve páginas HTML públicas, de hasta 4 MB, con su juego de caracteres original
// (la app lo decodifica). No sigue redirecciones a direcciones internas.
import { lookup } from 'node:dns/promises';
import net from 'node:net';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 12000;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

async function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { throw Object.assign(new Error('URL no válida'), { status: 400 }); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || (u.port && !['80', '443'].includes(u.port))) {
    throw Object.assign(new Error('URL no permitida'), { status: 400 });
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw Object.assign(new Error('No se encuentra el servidor'), { status: 502 });
  if (addrs.some(a => isPrivateIp(a.address))) throw Object.assign(new Error('URL no permitida'), { status: 400 });
  return u;
}

async function readLimited(r) {
  const reader = r.body.getReader();
  const chunks = [];
  let n = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_BYTES) {
      try { await reader.cancel(); } catch (_) {}
      throw Object.assign(new Error('La página supera 4 MB'), { status: 413 });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    let url = String(req.query?.url || '');
    let r = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = await checkUrl(url);
      r = await fetch(u.href, {
        signal: ctl.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        },
      });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        url = new URL(r.headers.get('location'), u).href;
        r = null;
        continue;
      }
      break;
    }
    if (!r) return res.status(508).json({ error: 'Demasiadas redirecciones' });
    if (!r.ok) return res.status(502).json({ error: `La web respondió ${r.status}` });
    const type = r.headers.get('content-type') || 'text/html';
    if (!/text\/html|application\/xhtml/i.test(type)) return res.status(415).json({ error: 'No es una página web' });
    const body = await readLimited(r);
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600');
    res.setHeader('Content-Type', type);
    return res.status(200).send(body);
  } catch (err) {
    const msg = err?.name === 'AbortError' ? 'Tiempo de espera agotado' : (err?.message || 'Error de descarga');
    return res.status(err?.status || 504).json({ error: msg });
  } finally {
    clearTimeout(t);
  }
}
