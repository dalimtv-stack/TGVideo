// api/frame-check.js  (función de Vercel)
// Sigue las redirecciones de un enlace (acortadores tipo cutt.ly) y dice si la web final
// permite mostrarse dentro de un <iframe> (cabeceras X-Frame-Options / CSP frame-ancestors).
// El navegador no deja leer esas cabeceras desde la app por CORS; por eso se mira aquí.

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd])/i;

function frameBlocked(headers) {
  const xfo = String(headers.get('x-frame-options') || '').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin')) return `X-Frame-Options: ${xfo}`;
  const csp = String(headers.get('content-security-policy') || '');
  const m = csp.match(/frame-ancestors([^;]*)/i);
  if (m && !/\*/.test(m[1])) return `frame-ancestors${m[1]}`;
  return '';
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=300');
  const url = String(req.query?.url || '');
  let parsed;
  try { parsed = new URL(url); } catch (_) { return res.status(400).json({ error: 'URL no válida' }); }
  if (!/^https?:$/.test(parsed.protocol) || PRIVATE_HOST.test(parsed.hostname)) {
    return res.status(400).json({ error: 'URL no permitida' });
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      signal: ctl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
      },
    });
    const reason = frameBlocked(r.headers);
    try { await r.body?.cancel(); } catch (_) {}
    return res.status(200).json({ finalUrl: r.url || url, status: r.status, blocked: Boolean(reason), reason });
  } catch (err) {
    return res.status(200).json({ finalUrl: url, blocked: null, error: String(err?.message || err) });
  } finally {
    clearTimeout(t);
  }
}
