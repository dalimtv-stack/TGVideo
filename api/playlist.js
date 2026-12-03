// api/playlist.js  (función de Vercel)
// Descarga una lista de canales M3U/M3U8 o JSON para la versión web. Muchas listas públicas
// (p. ej. TDTChannels) no envían cabeceras CORS y el navegador no deja leerlas desde la app.
// Solo devuelve texto que sea una lista de canales (M3U o JSON); un directo HLS o una web normal
// se rechazan con 415 para que la app siga su camino habitual. Tamaño máximo 8 MB.

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd])/i;
const MAX_BYTES = 8 * 1024 * 1024;
const HLS_TAGS = /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|KEY|MAP|I-FRAME|INDEPENDENT-SEGMENTS|PLAYLIST-TYPE)/i;

function listFormat(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!t) return '';
  if (/^#EXTM3U/i.test(t) || /^#EXTINF/im.test(t)) return HLS_TAGS.test(t) ? 'hls' : 'm3u';
  if (t[0] === '{' || t[0] === '[') {
    try { JSON.parse(t); return 'json'; } catch (_) { return ''; }
  }
  return '';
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
      throw new Error('La lista supera 8 MB');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const url = String(req.query?.url || '');
  let parsed;
  try { parsed = new URL(url); } catch (_) { return res.status(400).json({ error: 'URL no válida' }); }
  if (!/^https?:$/.test(parsed.protocol) || PRIVATE_HOST.test(parsed.hostname)) {
    return res.status(400).json({ error: 'URL no permitida' });
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'application/json, audio/x-mpegurl, application/vnd.apple.mpegurl, text/plain, */*',
      },
    });
    if (!r.ok) return res.status(502).json({ error: `El servidor de la lista respondió ${r.status}` });
    const text = await readLimited(r);
    const format = listFormat(text);
    if (format !== 'm3u' && format !== 'json') {
      return res.status(415).json({ error: format === 'hls' ? 'Es un directo HLS, no una lista' : 'No es una lista M3U ni JSON' });
    }
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
    res.setHeader('Content-Type', format === 'json' ? 'application/json; charset=utf-8' : 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('X-Playlist-Format', format);
    return res.status(200).send(text);
  } catch (err) {
    const msg = err?.name === 'AbortError' ? 'Tiempo de espera agotado' : (err?.message || 'Error de descarga');
    return res.status(504).json({ error: msg });
  } finally {
    clearTimeout(t);
  }
}
