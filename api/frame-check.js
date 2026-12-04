// api/frame-check.js  (función de Vercel)
// Sigue las redirecciones de un enlace (acortadores tipo cutt.ly, también los que usan una página
// intermedia con meta refresh / location en JavaScript) y dice si la web final permite mostrarse
// dentro de un <iframe> (cabeceras X-Frame-Options / CSP frame-ancestors) para el origen de la app.
// El navegador no deja leer esas cabeceras desde la app por CORS; por eso se mira aquí.
// Las respuestas de error (403/503, desafíos anti-bots) no cuentan como bloqueo: blocked = null.
// También devuelve el tipo (kind: hls/video/html/unknown), el Content-Type y, en páginas web, si hay
// indicios de reproductor (hints) para que la app no espere al detector de señal cuando no los hay.

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd])/i;
const MAX_HOPS = 4;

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

function frameBlocked(headers, origin) {
  const xfo = String(headers.get('x-frame-options') || '').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin')) return `X-Frame-Options: ${xfo}`;
  const csp = String(headers.get('content-security-policy') || '');
  for (const m of csp.matchAll(/frame-ancestors([^;,]*)/gi)) {
    const toks = m[1].trim().split(/\s+/).filter(Boolean);
    if (!toks.some((t) => sourceAllows(t, origin))) return `frame-ancestors ${toks.join(' ')}`;
  }
  return '';
}

async function readHead(r, max = 16384) {
  try {
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let out = '';
    let n = 0;
    while (n < max) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      out += dec.decode(value, { stream: true });
    }
    try { await reader.cancel(); } catch (_) {}
    return out;
  } catch (_) { return ''; }
}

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

// Indicios de reproductor en la página (si no hay ninguno, la app no espera al detector de señal)
const HINT_VIDEO_RE = /<video\b|jwplayer|clappr|videojs|video\.js|hls(?:\.min|\.light)?\.js|new\s+Hls\b|plyr|flowplayer|dplayer|\.m3u8|shaka-player|mpegts|flv\.js|bitmovin|theoplayer|fluidplayer|mediaelement|player\.js/i;
const HINT_IFRAME_RE = /<iframe\b/i;

function kindOf(contentType, body, url) {
  const ct = String(contentType || '').toLowerCase();
  const head = String(body || '').slice(0, 64).trimStart();
  if (head.startsWith('#EXTM3U') || /mpegurl/.test(ct)) return 'hls';
  if (/^video\//.test(ct) || /dash\+xml/.test(ct)) return 'video';
  if (/html|xhtml/.test(ct) || /^<(!doctype|html|head|body)/i.test(head)) return 'html';
  if (/\.m3u8(\?|$)/i.test(url)) return 'hls';
  return 'unknown';
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=300');
  const url = String(req.query?.url || '');
  const origin = String(req.query?.origin || '');
  let parsed;
  try { parsed = new URL(url); } catch (_) { return res.status(400).json({ error: 'URL no válida' }); }
  if (!/^https?:$/.test(parsed.protocol) || PRIVATE_HOST.test(parsed.hostname)) {
    return res.status(400).json({ error: 'URL no permitida' });
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  let current = url;
  try {
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const r = await fetch(current, {
        redirect: 'follow',
        signal: ctl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/vnd.apple.mpegurl,*/*;q=0.8',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        },
      });
      const finalUrl = r.url || current;
      const ct = String(r.headers.get('content-type') || '');
      let next = '';
      let body = '';
      if (r.ok && /html/i.test(ct)) {
        body = await readHead(r, 300000);
        next = nextHop(body, finalUrl);
        if (next) {
          let h;
          try { h = new URL(next).hostname; } catch (_) { h = ''; }
          if (!h || PRIVATE_HOST.test(h)) next = '';
        }
      } else if (r.ok && !/^video\//i.test(ct)) {
        // Puede ser un .m3u8 servido como text/plain u octet-stream: basta con el principio
        body = await readHead(r, 512);
      } else {
        try { await r.body?.cancel(); } catch (_) {}
      }
      if (next) { current = next; continue; }
      const kind = kindOf(ct, body, finalUrl);
      const hints = kind === 'html' && body ? { video: HINT_VIDEO_RE.test(body), iframe: HINT_IFRAME_RE.test(body) } : null;
      if (!r.ok) return res.status(200).json({ finalUrl, status: r.status, blocked: null, reason: '', kind, contentType: ct, hints });
      const reason = kind === 'html' ? frameBlocked(r.headers, origin) : '';
      return res.status(200).json({ finalUrl, status: r.status, blocked: Boolean(reason), reason, kind, contentType: ct, hints });
    }
    return res.status(200).json({ finalUrl: current, blocked: null, reason: '' });
  } catch (err) {
    return res.status(200).json({ finalUrl: current, blocked: null, error: String(err?.message || err) });
  } finally {
    clearTimeout(t);
  }
}
