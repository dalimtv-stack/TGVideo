// src/core/igeWorker.js
// Web Worker: descifra AES-256-IGE (MTProto) fuera del hilo principal.
// Mensaje de entrada: { id, key: Uint8Array(32), iv: Uint8Array(32), data: ArrayBuffer }
// Respuesta: { id, out: ArrayBuffer } (transferido, sin copia) o { id, error }.
// v0.9.93: con { offset, length } se descifra EN EL SITIO ese tramo del búfer recibido y se devuelve el
// mismo búfer (sin reservar otro de 1 MB por bloque): { id, out, offset, length }.
import { igeDecrypt } from './fastAes.js';

self.onmessage = (ev) => {
  const { id, key, iv, data, offset, length } = ev.data || {};
  try {
    if (offset != null) {
      const len = length - (length % 16);
      const view = new Uint8Array(data, offset, len);
      igeDecrypt(key, iv, view, null, view);
      self.postMessage({ id, out: data, offset, length: len }, [data]);
      return;
    }
    const out = igeDecrypt(key, iv, new Uint8Array(data));
    self.postMessage({ id, out: out.buffer }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
