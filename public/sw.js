// TGVideo · Service Worker de streaming.
// Una respuesta continua por rango, entregando cada bloque en cuanto está listo.
// Antes se esperaban 4 MB completos (8 bloques de Telegram) antes de entregar un solo byte.
const BLOCK_BYTES = 512 * 1024;
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/tgstream/')) return;
  event.respondWith(handleStream(event, url));
});
async function pickClient(event) {
  if (event.clientId) { const c = await self.clients.get(event.clientId); if (c) return c; }
  const all = await self.clients.matchAll({ type: 'window' });
  return all.find((c) => c.focused) || all[0];
}
function ask(client, payload, signal) {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    let timer, done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true; clearTimeout(timer);
      signal?.removeEventListener('abort', abort); ch.port1.close(); fn(value);
    };
    const abort = () => finish(reject, new Error('Lectura cancelada'));
    if (signal?.aborted) { ch.port2.close(); abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish(reject, new Error('Tiempo agotado leyendo Telegram')), 60000);
    ch.port1.onmessage = (m) => m.data.error
      ? finish(reject, new Error(m.data.error)) : finish(resolve, m.data);
    try { client.postMessage({ type: 'tgstream', ...payload }, [ch.port2]); }
    catch (err) { ch.port2.close(); finish(reject, err); }
  });
}
async function handleStream(event, url) {
  const id = url.pathname.split('/')[2];
  const range = event.request.headers.get('range');
  const match = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (range && (!match || (!match[1] && !match[2]))) return new Response('Rango no válido', { status: 416 });
  let start = match?.[1] ? Number(match[1]) : 0;
  let end = match?.[2] ? Number(match[2]) : null;
  const suffix = !!match && !match[1];
  if (!Number.isSafeInteger(start) || (end !== null && !Number.isSafeInteger(end))) return new Response('Rango no válido', { status: 416 });
  const client = await pickClient(event);
  if (!client) return new Response('Sin página', { status: 503 });
  const aborter = new AbortController();
  const abort = () => aborter.abort();
  event.request.signal.addEventListener('abort', abort, { once: true });
  if (event.request.signal.aborted) abort();
  const cleanup = () => event.request.signal.removeEventListener('abort', abort);
  try {
    let size;
    if (suffix) {
      const meta = await ask(client, { id, start: 0, end: 0 }, aborter.signal);
      size = meta.size; start = Math.max(0, size - end); end = size - 1;
    }
    const want = end === null ? start + BLOCK_BYTES - 1 : Math.min(end, start + BLOCK_BYTES - 1);
    const first = await ask(client, { id, start, end: want }, aborter.signal);
    size = first.size;
    if (start >= size || (end !== null && end < start)) {
      cleanup(); return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
    const last = Math.min(end ?? size - 1, size - 1);
    let position = start, buffered = first;
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const blockEnd = Math.min(last, position + BLOCK_BYTES - 1);
          const r = buffered || await ask(client, { id, start: position, end: blockEnd }, aborter.signal);
          buffered = null;
          const data = new Uint8Array(r.data), expected = blockEnd - position + 1;
          if (data.byteLength !== expected) throw new Error(`Rango incompleto: ${data.byteLength}/${expected} bytes`);
          controller.enqueue(data); position += data.byteLength;
          if (position > last) { cleanup(); controller.close(); }
        } catch (err) { cleanup(); controller.error(err); }
      },
      cancel() { cleanup(); aborter.abort(); },
    }, { highWaterMark: 0 });
    const headers = { 'Content-Type': first.mime || 'video/mp4', 'Content-Length': String(last - start + 1),
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (range) headers['Content-Range'] = `bytes ${start}-${last}/${size}`;
    return new Response(body, { status: range ? 206 : 200, headers });
  } catch (err) { cleanup(); return new Response(String(err?.message || err), { status: 502 }); }
}
