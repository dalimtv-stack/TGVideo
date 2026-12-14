// api/poster-image.js  (función de Vercel)
// Descarga una imagen externa (portadas de TheSportsDB, enlaces puestos a mano…) para la versión
// web. Muchas webs de imágenes no envían cabeceras CORS y el navegador no deja leer los bytes,
// así que la portada no se podía guardar en la caché local. Esta función la baja desde el
// servidor y la devuelve con CORS. Solo acepta imágenes (image/*) de hasta 10 MB.

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd])/i;
const MAX_BYTES = 10 * 1024 * 1024;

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
      throw new Error('La imagen supera 10 MB');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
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
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    });
    if (!r.ok) return res.status(502).json({ error: `El servidor de la imagen respondió ${r.status}` });
    const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) return res.status(415).json({ error: 'No es una imagen' });
    const body = await readLimited(r);
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800');
    return res.status(200).send(body);
  } catch (err) {
    const msg = err?.name === 'AbortError' ? 'Tiempo de espera agotado' : (err?.message || 'Error de descarga');
    return res.status(504).json({ error: msg });
  } finally {
    clearTimeout(t);
  }
}
