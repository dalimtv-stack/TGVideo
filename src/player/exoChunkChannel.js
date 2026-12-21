// src/player/exoChunkChannel.js
// v0.9.91 — Canal para entregar los trozos de vídeo de Telegram a ExoPlayer (servidor local de LocalStreamServer.java).
//
// Antes cada trozo (512 KB) se enviaba con un fetch POST nuevo a http://127.0.0.1/chunk. Mediciones con ADB del
// 18/12 (MiTV, mismo vídeo y mismos ajustes): con ArtPlayer el proceso del WebView se mantenía en ~250 MB durante
// 9 minutos; con ExoPlayer subía 20-30 MB por minuto (incluso en pausa, mientras el búfer de disco seguía bajando)
// hasta que Android cerraba la app. El montón de JavaScript no crecía (202 MB fijos): la memoria se quedaba en las
// copias que el WebView hace del cuerpo de cada POST, que no se liberan al ritmo al que llegan.
//
// Ahora se abre UNA conexión WebSocket con el servidor local y cada trozo viaja como dos mensajes seguidos:
//   texto  "C:<requestId>"  y a continuación el binario con los datos;
//   texto  "E:<requestId>"  si el trozo ha fallado.
// Si el WebSocket no se puede abrir o se cae, se vuelve automáticamente al POST de siempre: nunca deja de
// reproducir por culpa de este canal.

const OPEN_TIMEOUT_MS = 3000;
const MAX_BUFFERED_BYTES = 6 * 1024 * 1024;   // si el WebView aún no ha enviado esto, se espera antes de mandar más
const BUFFER_WAIT_MS = 15;
const BUFFER_WAIT_MAX_MS = 5000;
const RETRY_WS_AFTER_MS = 30000;              // tras un fallo del WebSocket se usa POST durante este tiempo

export function createChunkChannel(port) {
  let ws = null;
  let opening = null;
  let closed = false;
  let wsDisabledUntil = 0;
  let sentViaWs = 0;
  let sentViaPost = 0;

  function open() {
    if (closed || typeof WebSocket === 'undefined') return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    if (opening) return opening;
    if (Date.now() < wsDisabledUntil) return Promise.resolve(null);
    opening = new Promise((resolve) => {
      let done = false;
      let sock;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        opening = null;
        resolve(value);
      };
      const timer = setTimeout(() => {
        try { sock?.close(); } catch (_) {}
        wsDisabledUntil = Date.now() + RETRY_WS_AFTER_MS;
        finish(null);
      }, OPEN_TIMEOUT_MS);
      try {
        sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        sock.binaryType = 'arraybuffer';
      } catch (err) {
        wsDisabledUntil = Date.now() + RETRY_WS_AFTER_MS;
        finish(null);
        return;
      }
      sock.onopen = () => { ws = sock; finish(sock); };
      sock.onerror = () => {
        wsDisabledUntil = Date.now() + RETRY_WS_AFTER_MS;
        finish(null);
      };
      sock.onclose = () => {
        if (ws === sock) ws = null;
        if (!closed) wsDisabledUntil = Math.max(wsDisabledUntil, Date.now() + 1000);
        finish(null);
      };
    });
    return opening;
  }

  async function waitForRoom(sock) {
    const t0 = Date.now();
    while (sock.readyState === WebSocket.OPEN && sock.bufferedAmount > MAX_BUFFERED_BYTES) {
      if (Date.now() - t0 > BUFFER_WAIT_MAX_MS) break;
      await new Promise(r => setTimeout(r, BUFFER_WAIT_MS));
    }
    return sock.readyState === WebSocket.OPEN;
  }

  async function postChunk(requestId, chunk) {
    sentViaPost++;
    const res = await fetch(`http://127.0.0.1:${port}/chunk?requestId=${encodeURIComponent(requestId)}`, {
      method: 'POST',
      // text/plain = petición «simple»: sin OPTIONS previo (ni conexión extra) por cada bloque
      headers: { 'Content-Type': 'text/plain' },
      body: chunk
    });
    // Se descarta la respuesta (vacía) para que el WebView libere la petición ya
    try { await res.body?.cancel?.(); } catch (_) {}
  }

  async function postError(requestId) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/error?requestId=${encodeURIComponent(requestId)}`, { method: 'POST' });
      try { await res.body?.cancel?.(); } catch (_) {}
    } catch (_) {}
  }

  return {
    /** Entrega un trozo descargado. Usa el WebSocket si está disponible y, si no, el POST de siempre. */
    async sendChunk(requestId, chunk) {
      if (closed) return;
      const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk || 0);
      const sock = await open();
      if (sock && await waitForRoom(sock)) {
        try {
          sock.send(`C:${requestId}`);
          // Solo la parte del trozo que corresponde (un subarray enviaría el ArrayBuffer entero)
          const payload = (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength)
            ? data.buffer
            : data.slice().buffer;
          sock.send(payload);
          sentViaWs++;
          return;
        } catch (_) {
          wsDisabledUntil = Date.now() + RETRY_WS_AFTER_MS;
        }
      }
      await postChunk(requestId, data);
    },

    /** Avisa de que un trozo ha fallado (ExoPlayer lo vuelve a pedir). */
    async sendError(requestId) {
      if (!requestId) return;
      const sock = ws && ws.readyState === WebSocket.OPEN ? ws : null;
      if (sock) {
        try { sock.send(`E:${requestId}`); return; } catch (_) {}
      }
      await postError(requestId);
    },

    stats() {
      return { ws: sentViaWs, post: sentViaPost, open: !!(ws && ws.readyState === WebSocket.OPEN) };
    },

    close() {
      closed = true;
      try { ws?.close(); } catch (_) {}
      ws = null;
    },
  };
}