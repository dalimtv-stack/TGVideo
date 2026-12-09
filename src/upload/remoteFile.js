// src/upload/remoteFile.js
// Archivo remoto que se comporta como un File del navegador (name, size, type, slice, arrayBuffer)
// pero lee los bytes por HTTP Range bajo demanda. Así la subida a Telegram reutiliza el mismo
// flujo que un archivo local, sin guardar el vídeo en el dispositivo: los bloques pasan por memoria
// (como máximo unos pocos MB a la vez) y se envían directamente al canal.
//
// - Web: fetch con cabecera Range (el servidor debe permitir CORS; Jellyfin lo hace por defecto).
// Lo usan la subida desde Jellyfin (jellyfinSource.js) y desde cualquier URL (urlSource.js).
// - APK: CapacitorHttp (sin CORS ni bloqueo de contenido mixto http/https).
import { CapacitorHttp } from '@capacitor/core';

const BLOCK_SIZE = 4 * 1024 * 1024; // Se descarga en bloques de 4 MB y se trocea en partes de 512 KB
const MAX_CACHED_BLOCKS = 6;         // ~24 MB de memoria como máximo
const MAX_RETRIES = 6;
const REQUEST_TIMEOUT_MS = 60000;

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

/**
 * Lee el rango [start, end) (end exclusivo) de una URL. Devuelve Uint8Array.
 * Lanza error si el servidor ignora el Range y devuelve el archivo completo.
 */
export async function fetchRange(url, start, end, headers = {}) {
  const rangeHeader = `bytes=${start}-${end - 1}`;
  const expected = end - start;
  if (isNativeAndroid() && CapacitorHttp?.request) {
    const res = await CapacitorHttp.request({
      method: 'GET',
      url,
      headers: { ...headers, Range: rangeHeader },
      responseType: 'arraybuffer',
      connectTimeout: REQUEST_TIMEOUT_MS,
      readTimeout: REQUEST_TIMEOUT_MS,
    });
    if (res.status !== 206 && !(res.status === 200 && start === 0)) {
      throw httpError(res.status);
    }
    const bytes = typeof res.data === 'string' ? base64ToBytes(res.data) : new Uint8Array(res.data || []);
    if (bytes.length < expected) throw new Error(`Respuesta incompleta del servidor (${bytes.length}/${expected} bytes)`);
    return bytes.length > expected ? bytes.subarray(0, expected) : bytes;
  }

  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { ...headers, Range: rangeHeader }, signal: ctrl?.signal, cache: 'no-store' });
    if (res.status === 200 && start > 0) {
      ctrl?.abort();
      throw new Error('El servidor no admite descargas parciales (Range); no se puede subir sin descargarlo entero');
    }
    if (!res.ok) throw httpError(res.status);
    if (res.status === 200) {
      // Servidor sin Range pero empezamos en 0: leer solo lo necesario y cortar
      const reader = res.body.getReader();
      const out = new Uint8Array(expected);
      let got = 0;
      while (got < expected) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.length, expected - got);
        out.set(value.subarray(0, take), got);
        got += take;
      }
      try { ctrl?.abort(); } catch (_) {}
      if (got < expected) throw new Error(`Respuesta incompleta del servidor (${got}/${expected} bytes)`);
      return out;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length < expected) throw new Error(`Respuesta incompleta del servidor (${buf.length}/${expected} bytes)`);
    return buf.length > expected ? buf.subarray(0, expected) : buf;
  } finally {
    clearTimeout(timer);
  }
}

function httpError(status) {
  const err = new Error(
    status === 401 || status === 403 ? `Acceso denegado por el servidor (HTTP ${status}). Revisa la clave API o el permiso de descarga.`
      : status === 404 ? 'El archivo ya no existe en el servidor (HTTP 404)'
        : `Error del servidor (HTTP ${status})`
  );
  err.httpStatus = status;
  return err;
}

/** Origen compartido por todos los trozos (slice) de un mismo archivo remoto: caché de bloques. */
class RemoteSource {
  constructor(url, size, headers) {
    this.url = url;
    this.size = size;
    this.headers = headers || {};
    this.blocks = new Map(); // índice -> Promise<Uint8Array>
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
    let lastErr = null;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        return await fetchRange(this.url, start, end, this.headers);
      } catch (err) {
        lastErr = err;
        if (err?.httpStatus && [401, 403, 404].includes(err.httpStatus)) throw err;
        if (/no admite descargas parciales/.test(err?.message || '')) throw err;
        await sleep(800 * Math.min(attempt + 1, 5));
      }
    }
    throw lastErr || new Error('No se pudo leer el archivo remoto');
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
      // Precarga del siguiente bloque para que Telegram no espere a la red
      const nextIdx = idx + 1;
      if (nextIdx * BLOCK_SIZE < this.size && !this.blocks.has(nextIdx)) this.getBlock(nextIdx).catch(() => {});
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
    this._source = source || new RemoteSource(url, size, headers);
    this._start = start;
    this._end = end == null ? size : end;
    this.size = this._end - this._start;
    this.lastModified = Date.now();
  }

  slice(start = 0, end = this.size) {
    const s = Math.max(0, Math.min(this.size, start < 0 ? this.size + start : start));
    const e = Math.max(s, Math.min(this.size, end < 0 ? this.size + end : end));
    return new RemoteFile({
      url: this.url, name: this.name, type: this.type, origin: this.origin, probeInfo: this.probeInfo,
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
