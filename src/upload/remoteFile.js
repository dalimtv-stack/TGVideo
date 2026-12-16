// src/upload/remoteFile.js
// Archivo remoto que se comporta como un File del navegador (name, size, type, slice, arrayBuffer)
// pero lee los bytes por HTTP Range bajo demanda. Así la subida a Telegram reutiliza el mismo
// flujo que un archivo local, sin guardar el vídeo en el dispositivo: los bloques pasan por memoria
// (como máximo unos pocos MB a la vez) y se envían directamente al canal.
//
// - Web: fetch con cabecera Range (el servidor debe permitir CORS; Jellyfin lo hace por defecto).
// - APK: CapacitorHttp (sin CORS ni bloqueo de contenido mixto http/https).
// Lo usan la subida desde Jellyfin (jellyfinSource.js) y desde cualquier URL (urlSource.js).
//
// Pensado para conexiones móviles inestables:
// - Ninguna lectura puede quedarse colgada: en la web se corta si pasan STALL_MS sin recibir datos;
//   en la APK hay un tiempo máximo por bloque según su tamaño.
// - Los fallos de red se reintentan sin límite de intentos (con espera creciente y esperando a que
//   vuelva la conexión) hasta MAX_OFFLINE_MS seguidos sin poder leer nada.
// - Al pausar la tarea se cortan las lecturas en curso y no se precarga nada; al reanudar se repiten.
// - Jellyfin: la clave API se puede cambiar con la subida en marcha (setRemoteUrl). Si Jellyfin rechaza
//   la clave (HTTP 401/403) la subida no falla: espera hasta AUTH_WAIT_MS a que se ponga otra con
//   «🔗 URL › Cambiar clave» y sigue por el mismo bloque.
import { CapacitorHttp } from '@capacitor/core';

const BLOCK_SIZE = 2 * 1024 * 1024;  // Bloques de 2 MB (se trocean en partes de 512 KB para Telegram)
const MAX_CACHED_BLOCKS = 8;         // ~16 MB de memoria como máximo
const STALL_MS = 25000;              // Web: sin recibir ningún byte en este tiempo → cortar y reintentar
const CONNECT_TIMEOUT_MS = 20000;
const MIN_NATIVE_SPEED = 24 * 1024;  // APK: tiempo máximo por bloque suponiendo al menos 24 KB/s
const MAX_OFFLINE_MS = 10 * 60 * 1000;
const AUTH_WAIT_MS = 30 * 60 * 1000;  // Clave rechazada: tiempo máximo esperando una clave nueva

export function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** Espera a que el dispositivo vuelva a tener red (o como mucho maxMs). */
function waitForOnline(maxMs) {
  if (!isOffline() || typeof window === 'undefined') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); window.removeEventListener('online', done); resolve(); };
    const timer = setTimeout(done, maxMs);
    window.addEventListener('online', done);
  });
}

function httpError(status) {
  const err = new Error(
    status === 401 || status === 403 ? `Acceso denegado por el servidor (HTTP ${status}). Revisa la clave API, el permiso de descarga o si el enlace ha caducado.`
      : status === 404 ? 'El archivo ya no existe en el servidor (HTTP 404)'
        : status === 416 ? 'El servidor rechazó el rango pedido (HTTP 416); puede que el archivo haya cambiado'
          : `Error del servidor (HTTP ${status})`
  );
  err.httpStatus = status;
  return err;
}

function noRangeError() {
  const err = new Error('El servidor no admite descargas parciales (Range); no se puede subir sin descargarlo entero');
  err.fatal = true;
  return err;
}

/**
 * Lee el rango [start, end) (end exclusivo) de una URL. Devuelve Uint8Array.
 * Lanza error si el servidor ignora el Range y devuelve el archivo completo.
 * opts.signal permite cortar la lectura (p. ej. al pausar).
 */
export async function fetchRange(url, start, end, headers = {}, opts = {}) {
  const rangeHeader = `bytes=${start}-${end - 1}`;
  const expected = end - start;
  const { signal = null } = opts;
  if (signal?.aborted) throw signal.reason || new Error('Lectura interrumpida');

  if (isNativeAndroid() && CapacitorHttp?.request) {
    // CapacitorHttp no se puede cancelar ni da progreso: tiempo máximo según el tamaño y se
    // abandona la respuesta si se pausa (la petición nativa termina sola en segundo plano).
    const maxMs = CONNECT_TIMEOUT_MS + Math.ceil(expected / MIN_NATIVE_SPEED) * 1000;
    let timer = null;
    let onAbort = null;
    try {
      const res = await Promise.race([
        CapacitorHttp.request({
          method: 'GET',
          url,
          headers: { ...headers, Range: rangeHeader },
          responseType: 'arraybuffer',
          connectTimeout: CONNECT_TIMEOUT_MS,
          readTimeout: STALL_MS,
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('El servidor de origen tarda demasiado en enviar datos')), maxMs); }),
        new Promise((_, reject) => {
          if (!signal) return;
          onAbort = () => reject(signal.reason || new Error('Lectura interrumpida'));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (res.status === 200 && start > 0) throw noRangeError();
      if (res.status !== 206 && res.status !== 200) throw httpError(res.status);
      const bytes = typeof res.data === 'string' ? base64ToBytes(res.data) : new Uint8Array(res.data || []);
      if (bytes.length < expected) throw new Error(`Respuesta incompleta del servidor (${bytes.length}/${expected} bytes)`);
      return bytes.length > expected ? bytes.subarray(0, expected) : bytes;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  // Web: se lee el cuerpo poco a poco y se corta si deja de llegar información
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  let stallTimer = null;
  let stalled = false;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; ctrl.abort(); }, STALL_MS);
  };
  try {
    armStall();
    const res = await fetch(url, { headers: { ...headers, Range: rangeHeader }, signal: ctrl.signal, cache: 'no-store' });
    if (res.status === 200 && start > 0) throw noRangeError();
    if (!res.ok) throw httpError(res.status);
    const out = new Uint8Array(expected);
    let got = 0;
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      while (got < expected) {
        armStall();
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.length, expected - got);
        out.set(value.subarray(0, take), got);
        got += take;
      }
      // Si el servidor ignoró el Range (200 desde 0) no seguir descargando el resto
      try { reader.cancel(); } catch (_) {}
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      got = Math.min(buf.length, expected);
      out.set(buf.subarray(0, got));
    }
    if (got < expected) throw new Error(`Respuesta incompleta del servidor (${got}/${expected} bytes)`);
    return out;
  } catch (err) {
    if (stalled) throw new Error('El servidor de origen dejó de enviar datos');
    if (signal?.aborted) throw signal.reason || err;
    throw err;
  } finally {
    clearTimeout(stallTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

class PausedError extends Error {
  constructor() { super('Lectura en pausa'); this.paused = true; }
}

/** Origen compartido por todos los trozos (slice) de un mismo archivo remoto: caché de bloques. */
class RemoteSource {
  constructor(url, size, headers, waitForAuth = false) {
    this.url = url;
    this.size = size;
    this.headers = headers || {};
    this.waitForAuth = Boolean(waitForAuth);
    this.urlVersion = 0;
    this.blocks = new Map(); // índice -> Promise<Uint8Array>
    this.inflight = new Set(); // AbortController de las lecturas en curso
    this.control = null;
    this.listeners = null;
  }

  /** Une el archivo a la tarea de la barra de subidas (pausa, cancelación y avisos de estado). */
  attachTask(control) {
    this.detachTask();
    this.control = control || null;
    const taskId = control?.taskId != null ? String(control.taskId) : null;
    if (!taskId || typeof document === 'undefined') return;
    const onPause = (e) => { if (String(e?.detail?.taskId) === taskId) this.abortInflight(new PausedError()); };
    const onCancel = (e) => { if (String(e?.detail?.taskId) === taskId) this.abortInflight(new Error('Subida cancelada por el usuario')); };
    document.addEventListener('tgv:task-paused', onPause);
    document.addEventListener('tgv:task-cancelled', onCancel);
    document.addEventListener('tgv:task-restarted', onCancel);
    this.listeners = { onPause, onCancel };
  }

  detachTask() {
    if (this.listeners && typeof document !== 'undefined') {
      document.removeEventListener('tgv:task-paused', this.listeners.onPause);
      document.removeEventListener('tgv:task-cancelled', this.listeners.onCancel);
      document.removeEventListener('tgv:task-restarted', this.listeners.onCancel);
    }
    this.listeners = null;
    this.control = null;
  }

  abortInflight(reason) {
    for (const c of this.inflight) { try { c.abort(reason); } catch (_) {} }
    this.inflight.clear();
    // Las lecturas cortadas esperan a que se reanude y vuelven a pedir su bloque
  }

  /**
   * Cambia la dirección de lectura (p. ej. la misma de Jellyfin con otra clave API). Los bloques ya
   * leídos siguen valiendo; los que fallen con la dirección anterior se vuelven a pedir con la nueva.
   */
  setUrl(url) {
    const next = String(url || '');
    if (!next || next === this.url) return;
    this.url = next;
    this.urlVersion++;
    console.info('[remoteFile] Dirección de origen actualizada (clave nueva); la subida sigue');
  }

  /** Clave rechazada: espera a que se cambie la dirección (o cancelación / AUTH_WAIT_MS). */
  async waitForNewUrl(version, err) {
    const since = Date.now();
    console.warn(`[remoteFile] El servidor rechazó el acceso (HTTP ${err?.httpStatus}); esperando una clave nueva…`);
    while (this.urlVersion === version) {
      if (this.isCancelled()) throw new Error('Subida cancelada por el usuario');
      if (Date.now() - since > AUTH_WAIT_MS) throw err;
      if (this.isPaused() && typeof this.control?.waitIfPaused === 'function') {
        await this.control.waitIfPaused();
        continue;
      }
      const left = Math.max(1, Math.round((AUTH_WAIT_MS - (Date.now() - since)) / 60000));
      this.status(`🔑 Jellyfin ha rechazado la clave API (HTTP ${err?.httpStatus}). Cámbiala en «🔗 URL › Cambiar clave»; la subida sigue donde iba (espera ${left} min más).`);
      await sleep(1000);
    }
  }

  isCancelled() {
    try { return Boolean(this.control?.isCancelled?.()); } catch (_) { return false; }
  }

  isPaused() {
    try { return Boolean(this.control?.isPaused?.()); } catch (_) { return false; }
  }

  status(msg) {
    if (this.isPaused()) return;
    try { this.control?.onStatus?.(msg); } catch (_) {}
  }

  getBlock(idx) {
    let p = this.blocks.get(idx);
    if (p) {
      // LRU: mover al final
      this.blocks.delete(idx);
      this.blocks.set(idx, p);
      return p;
    }
    const start = idx * BLOCK_SIZE;
    const end = Math.min(this.size, start + BLOCK_SIZE);
    p = this.downloadWithRetry(start, end);
    p.catch(() => { if (this.blocks.get(idx) === p) this.blocks.delete(idx); });
    this.blocks.set(idx, p);
    while (this.blocks.size > MAX_CACHED_BLOCKS) {
      const oldest = this.blocks.keys().next().value;
      this.blocks.delete(oldest);
    }
    return p;
  }

  async downloadWithRetry(start, end) {
    let attempt = 0;
    let failingSince = 0;
    let lastErr = null;
    for (;;) {
      if (this.isCancelled()) throw new Error('Subida cancelada por el usuario');
      if (this.isPaused() && typeof this.control?.waitIfPaused === 'function') {
        await this.control.waitIfPaused();
        if (this.isCancelled()) throw new Error('Subida cancelada por el usuario');
      }
      const ctrl = new AbortController();
      this.inflight.add(ctrl);
      const version = this.urlVersion;
      try {
        const bytes = await fetchRange(this.url, start, end, this.headers, { signal: ctrl.signal });
        if (attempt > 0) console.info(`[remoteFile] Conexión con el origen recuperada tras ${attempt} reintento(s)`);
        return bytes;
      } catch (err) {
        if (err?.paused || this.isPaused()) continue; // al reanudar se vuelve a pedir el bloque
        if (this.isCancelled()) throw new Error('Subida cancelada por el usuario');
        if (err?.fatal) throw err;
        if (err?.httpStatus === 401 || err?.httpStatus === 403) {
          // Se cambió la clave mientras se leía: repetir con la dirección nueva
          if (this.urlVersion !== version) continue;
          if (this.waitForAuth) { await this.waitForNewUrl(version, err); continue; }
        }
        if (err?.httpStatus && [401, 403, 404, 410, 416].includes(err.httpStatus)) throw err;
        lastErr = err;
        attempt++;
        if (!failingSince) failingSince = Date.now();
        if (Date.now() - failingSince > MAX_OFFLINE_MS) {
          throw new Error(`Sin poder leer del servidor de origen durante 10 minutos: ${lastErr?.message || lastErr}`);
        }
        const waitMs = Math.min(15000, 1000 * 2 ** Math.min(attempt - 1, 4));
        const offline = isOffline();
        console.warn(`[remoteFile] Fallo leyendo bytes ${start}-${end - 1} (intento ${attempt}${offline ? ', sin red' : ''}):`, err?.message || err);
        this.status(offline
          ? '📶 Sin conexión. La subida seguirá sola cuando vuelva la red…'
          : `📶 Conexión inestable con el servidor de origen, reintentando en ${Math.round(waitMs / 1000)} s (intento ${attempt})…`);
        if (offline) await waitForOnline(MAX_OFFLINE_MS);
        else await sleep(waitMs);
      } finally {
        this.inflight.delete(ctrl);
      }
    }
  }

  async read(start, end) {
    const out = new Uint8Array(end - start);
    let pos = start;
    while (pos < end) {
      const idx = Math.floor(pos / BLOCK_SIZE);
      const blockStart = idx * BLOCK_SIZE;
      const block = await this.getBlock(idx);
      const from = pos - blockStart;
      const to = Math.min(block.length, end - blockStart);
      out.set(block.subarray(from, to), pos - start);
      pos = blockStart + to;
      // Precarga del siguiente bloque para que Telegram no espere a la red (no en pausa)
      const nextIdx = idx + 1;
      if (!this.isPaused() && nextIdx * BLOCK_SIZE < this.size && !this.blocks.has(nextIdx)) this.getBlock(nextIdx).catch(() => {});
    }
    return out;
  }
}

/**
 * Archivo remoto compatible con el flujo de subida (uploadFileChunked / uploadMultiPartFile).
 * `probeInfo` permite dar duración, dimensiones y miniatura sin abrir el vídeo en el navegador.
 */
export class RemoteFile {
  constructor({ url, size, name, type = '', headers = {}, probeInfo = null, origin = 'remote', source = null, start = 0, end = null }) {
    this.url = url;
    this.name = name;
    this.type = type;
    this.origin = origin;
    this.isRemote = true;
    this.probeInfo = probeInfo;
    // Jellyfin: si rechaza la clave se espera a que se ponga otra (la de una URL directa no se cambia)
    this._source = source || new RemoteSource(url, size, headers, origin === 'jellyfin');
    this._start = start;
    this._end = end == null ? size : end;
    this.size = this._end - this._start;
    this.lastModified = Date.now();
  }

  /**
   * Une el archivo a su tarea de subida: { taskId, isCancelled, isPaused, waitIfPaused, onStatus }.
   * Vale para todos los trozos (slice), que comparten origen.
   */
  attachTask(control) {
    this._source.attachTask(control);
  }

  detachTask() {
    this._source.detachTask();
  }

  /** Cambia la dirección de lectura de este archivo y de todos sus trozos (misma fuente). */
  setRemoteUrl(url) {
    this._source.setUrl(url);
    this.url = this._source.url;
  }

  /** Dirección actual de lectura (puede haber cambiado con setRemoteUrl). */
  get currentUrl() {
    return this._source.url;
  }

  slice(start = 0, end = this.size) {
    const s = Math.max(0, Math.min(this.size, start < 0 ? this.size + start : start));
    const e = Math.max(s, Math.min(this.size, end < 0 ? this.size + end : end));
    return new RemoteFile({
      url: this._source.url, name: this.name, type: this.type, origin: this.origin, probeInfo: this.probeInfo,
      source: this._source, start: this._start + s, end: this._start + e, size: this._source.size,
    });
  }

  async arrayBuffer() {
    const bytes = await this._source.read(this._start, this._end);
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  /** Duración, dimensiones y miniatura conocidas de antemano (equivalente a probeVideo). */
  async probe() {
    const info = this.probeInfo || {};
    if (typeof info.probe === 'function') {
      try {
        const r = await info.probe();
        return { duration: r?.duration || 0, width: r?.width || 0, height: r?.height || 0, thumb: r?.thumb || null };
      } catch (_) {
        return { duration: 0, width: 0, height: 0, thumb: null };
      }
    }
    let thumb = null;
    if (typeof info.getThumb === 'function') {
      try { thumb = await info.getThumb(); } catch (_) { thumb = null; }
    }
    return { duration: info.duration || 0, width: info.width || 0, height: info.height || 0, thumb };
  }
}
