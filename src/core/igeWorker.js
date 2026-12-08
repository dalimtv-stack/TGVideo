// src/core/igeWorker.js
// Web Worker: descifra AES-256-IGE (MTProto) fuera del hilo principal.
// Mensaje de entrada: { id, key: Uint8Array(32), iv: Uint8Array(32), data: ArrayBuffer }
// Respuesta: { id, out: ArrayBuffer } (transferido, sin copia) o { id, error }.
import { igeDecrypt } from './fastAes.js';

self.onmessage = (ev) => {
  const { id, key, iv, data } = ev.data || {};
  try {
    const out = igeDecrypt(key, iv, new Uint8Array(data));
    self.postMessage({ id, out: out.buffer }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
