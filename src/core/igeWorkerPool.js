// src/core/igeWorkerPool.js
// Descifrado MTProto (AES-256-IGE) de los mensajes GRANDES en Web Workers.
//
// Por qué (logs del 07/12 y 08/12, Fire TV Stick 4K con APK): en PC la reproducción va bien, pero en el
// Fire TV la descarga se queda en ~3 MB/s con cualquier concurrencia y la latencia por bloque crece con
// cada descarga añadida (1,2 s → 3 s): todo pasa por UN solo hilo. La capa ofuscada ya va por WebCrypto
// (nativo), pero el IGE de cada bloque de 512 KB se descifraba en JS en el hilo principal, el mismo que
// atiende ExoPlayer, la interfaz y los sockets. Aquí cada bloque grande se descifra en un Worker (uno por
// núcleo libre), así las 4 conexiones de descarga descifran en paralelo y el hilo principal queda libre.
//
// Se sustituye MTProtoState.decryptMessageData SOLO para cuerpos ≥ 32 KB (bloques de archivo); el resto
// usa el original de GramJS. La lógica es la misma que la de GramJS 2.26 (comprobación de auth key,
// msg_key por SHA-256, ids duplicados). Se verifica al arrancar contra igeDecrypt; si falla o un Worker da
// error, se descifra en el hilo principal como antes. Desactivar: localStorage 'tgvideo_ige_workers' = '0'.
import { Buffer } from 'buffer';
import { helpers } from 'telegram';
import { MTProtoState } from 'telegram/network/MTProtoState';
import { BinaryReader } from 'telegram/extensions';
import { TLMessage } from 'telegram/tl/core';
import { SecurityError, InvalidBufferError } from 'telegram/errors';
import { igeDecrypt } from './fastAes.js';
import { getLoadProfile } from '../settings/loadMode.js';

const MIN_WORKER_BYTES = 32 * 1024;
const JOB_TIMEOUT_MS = 15000;

let workers = [];
let jobs = new Map();
let nextId = 1;
let enabled = false;
let installed = false;
let stats = { worker: 0, main: 0, errors: 0, inPlace: 0 };

/*
 * v0.9.93: búferes que son SOLO de un mensaje recibido (los crea el descifrado de la capa ofuscada de
 * tgFastTransport.js para cada paquete y nadie más los usa). Esos se pasan al Worker sin copiarlos y se
 * descifran allí en el sitio: antes cada bloque de 1 MB creaba dos copias más (la de envío y la de vuelta).
 */
const exclusive = new WeakSet();
export function markExclusive(buf) {
  try { if (buf?.buffer) exclusive.add(buf.buffer); } catch (_) { /* sin WeakSet */ }
  return buf;
}

/** Trabajos de descifrado esperando a un Worker (para el informe de salud). */
export function getIgeJobCount() { return jobs.size; }

function wanted() {
  try { return localStorage.getItem('tgvideo_ige_workers') !== '0'; } catch (_) { return true; }
}

function poolSize() {
  const cores = Number(typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
  // Modo de carga del dispositivo (Ajustes > Reproducción): leve 2, suave 1. Se aplica al abrir la app.
  return Math.max(1, Math.min(4, cores - 1, getLoadProfile().decryptWorkers));
}

function spawn() {
  const w = new Worker(new URL('./igeWorker.js', import.meta.url), { type: 'module' });
  w.busy = 0;
  w.onmessage = (ev) => {
    const { id, out, error, offset, length } = ev.data || {};
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    clearTimeout(job.timer);
    w.busy = Math.max(0, w.busy - 1);
    if (error || !out) job.reject(new Error(error || 'sin datos'));
    else job.resolve(offset != null ? new Uint8Array(out, offset, length) : new Uint8Array(out));
  };
  w.onerror = (ev) => {
    console.warn('[igeWorkers] Error en un Worker:', ev?.message || ev);
    for (const [id, job] of jobs) if (job.worker === w) { jobs.delete(id); clearTimeout(job.timer); job.reject(new Error('worker caído')); }
    w.busy = 0;
  };
  return w;
}

function runInWorker(key, iv, cipher, inPlace = false) {
  let w = workers[0];
  for (const c of workers) if (c.busy < w.busy) w = c;
  const id = nextId++;
  let msg, transfer;
  if (inPlace) {
    // Búfer exclusivo de este mensaje: se transfiere tal cual y el Worker descifra el tramo en el sitio
    msg = { id, key: new Uint8Array(key), iv: new Uint8Array(iv), data: cipher.buffer, offset: cipher.byteOffset, length: cipher.length };
    transfer = [cipher.buffer];
  } else {
    // copia propia del cifrado (el Buffer de GramJS puede compartir memoria con el búfer del socket)
    const data = new Uint8Array(cipher.length);
    data.set(cipher);
    msg = { id, key: new Uint8Array(key), iv: new Uint8Array(iv), data: data.buffer };
    transfer = [data.buffer];
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!jobs.has(id)) return;
      jobs.delete(id);
      w.busy = Math.max(0, w.busy - 1);
      reject(new Error('timeout'));
    }, JOB_TIMEOUT_MS);
    jobs.set(id, { resolve, reject, timer, worker: w });
    w.busy++;
    w.postMessage(msg, transfer);
  });
}

/** IGE de un bloque grande: en Worker si se puede; si no, en el hilo principal. */
async function decryptIgeAsync(key, iv, cipher, inPlace = false) {
  if (enabled && workers.length) {
    try {
      const out = await runInWorker(key, iv, cipher, inPlace);
      stats.worker++;
      if (inPlace) stats.inPlace++;
      return out;
    } catch (err) {
      stats.errors++;
      // El búfer ya se transfirió (está vacío aquí): este mensaje se descarta y el bloque se vuelve a
      // pedir (tgDownloadPool.js reintenta). Pasa solo si un Worker cae o tarda más de 15 s.
      if (inPlace) throw new SecurityError(`Descifrado en Worker fallido: ${err?.message || err}`);
      if (stats.errors <= 3) console.warn('[igeWorkers] Descifrado en Worker fallido, se usa el hilo principal:', err?.message || err);
      if (stats.errors >= 20) { enabled = false; console.warn('[igeWorkers] Demasiados fallos: desactivado.'); }
    }
  }
  stats.main++;
  return igeDecrypt(key, iv, cipher);
}

async function selfTest() {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(32));
  const blob = crypto.getRandomValues(new Uint8Array(64 * 1024));
  const ref = igeDecrypt(key, iv, blob);
  const results = await Promise.all(workers.map((w) => {
    const id = nextId++;
    const data = blob.slice();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { jobs.delete(id); reject(new Error('timeout en la verificación')); }, 5000);
      jobs.set(id, { resolve, reject, timer, worker: w });
      w.busy++;
      w.postMessage({ id, key, iv, data: data.buffer }, [data.buffer]);
    });
  }));
  return results.every((out) => out.length === ref.length && out.every((b, i) => b === ref[i]));
}

function install() {
  if (installed) return;
  installed = true;
  const original = MTProtoState.prototype.decryptMessageData;
  MTProtoState.prototype.decryptMessageData = async function decryptMessageDataPooled(body) {
    if (!enabled || !body || body.length < MIN_WORKER_BYTES) return original.call(this, body);
    // ---- igual que GramJS 2.26 (MTProtoState.decryptMessageData), con el IGE fuera del hilo ----
    if (!this.authKey) throw new Error('Auth key unset');
    if (body.length < 8) throw new InvalidBufferError(body);
    const keyId = helpers.readBigIntFromBuffer(body.slice(0, 8));
    if (!this.authKey.keyId || keyId.neq(this.authKey.keyId)) {
      throw new SecurityError('Server replied with an invalid auth key');
    }
    const authKey = this.authKey.getKey();
    if (!authKey) throw new SecurityError('Unset AuthKey');
    // copia propia (16 bytes): el búfer del mensaje puede ir al Worker y quedarse vacío aquí
    const msgKey = Buffer.from(body.subarray(8, 24));
    const { iv, key } = await this._calcKey(authKey, msgKey, false);
    const inPlace = exclusive.has(body.buffer) && enabled && workers.length > 0;
    if (inPlace) exclusive.delete(body.buffer);
    const dec = await decryptIgeAsync(key, iv, body.subarray(24), inPlace);
    const plain = Buffer.from(dec.buffer, dec.byteOffset, dec.length);
    const ourKey = await helpers.sha256(Buffer.concat([authKey.slice(96, 96 + 32), plain]));
    if (!msgKey.equals(ourKey.slice(8, 24))) {
      throw new SecurityError("Received msg_key doesn't match with expected one");
    }
    const reader = new BinaryReader(plain);
    reader.readLong(); // salt
    reader.readLong(); // id de sesión (GramJS tampoco lo comprueba)
    const remoteMsgId = reader.readLong();
    if (this.msgIds.includes(remoteMsgId.toString()) && this.securityChecks) {
      throw new SecurityError('Duplicate msgIds');
    }
    if (this.msgIds.length > 500) this.msgIds.shift();
    this.msgIds.push(remoteMsgId.toString());
    const remoteSequence = reader.readInt();
    reader.readInt(); // longitud del objeto interior
    const obj = reader.tgReadObject();
    return new TLMessage(remoteMsgId, remoteSequence, obj);
  };
}

/**
 * Arranca el pool (llamar una vez antes de crear el TelegramClient). No bloquea: hasta que la
 * verificación termina, todo se descifra como antes.
 */
export function startIgeWorkers() {
  if (installed || !wanted() || typeof Worker === 'undefined' || typeof window === 'undefined') return;
  try {
    workers = Array.from({ length: poolSize() }, spawn);
    install();
  } catch (err) {
    console.warn('[igeWorkers] No se pudieron crear los Workers:', err?.message || err);
    workers = [];
    return;
  }
  selfTest().then((ok) => {
    enabled = ok;
    if (ok) console.info(`[igeWorkers] Descifrado MTProto en ${workers.length} Workers (bloques ≥ 32 KB).`);
    else console.warn('[igeWorkers] Verificación fallida: se descifra en el hilo principal.');
  }).catch((err) => {
    console.warn('[igeWorkers] Verificación fallida:', err?.message || err);
  });
  if (typeof window !== 'undefined') window.__tgIgeStats = () => ({ enabled, workers: workers.length, ...stats });
}
