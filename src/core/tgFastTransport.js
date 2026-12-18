// src/core/tgFastTransport.js
// Transporte rápido para GramJS en navegador / WebView (web y APK).
//
// Diagnóstico (log del 07/12/2026, Fire TV): la reproducción se quedaba en ~1,1 MB/s con 4 conexiones,
// latencia de 4-12 s por bloque y el hilo JS con 300-500 ms de lag constante (picos de 16 s). La red no
// era el límite: era la CPU del hilo principal descifrando lo que llega de Telegram.
//
// Qué se cambia (sin tocar node_modules):
//  1. Capa ofuscada (AES-256-CTR, todo byte recibido): GramJS la hace byte a byte creando Buffers por
//     bloque (~10 MB/s en un PC, ~1 MB/s en un Fire TV). Aquí las lecturas grandes van por WebCrypto
//     (nativo, con instrucciones AES del procesador y fuera del hilo JS) y las pequeñas por fastAes.js.
//  2. WebSocket: GramJS concatena TODO el búfer pendiente en cada mensaje y en cada lectura (coste
//     cuadrático, de ahí los picos de varios segundos) y serializa todos los sockets con un mutex global.
//     Aquí se usa una cola de trozos y cada lectura copia solo lo que necesita.
//  3. MTProto (AES-256-IGE): se sustituye el descifrado por la versión de fastAes.js (~1,5x) y los
//     bloques grandes se descifran en Web Workers (igeWorkerPool.js), en paralelo y fuera del hilo JS.
// Cada pieza se verifica al arrancar contra la implementación original; si algo no cuadra se usa la de
// GramJS. Para desactivarlo todo: localStorage.setItem('tgvideo_fast_crypto', '0') y recargar.
import { Buffer } from 'buffer';
import { ConnectionTCPObfuscated } from 'telegram/network';
import { PromisedWebSockets } from 'telegram/extensions';
import { IGE } from 'telegram/crypto/IGE';
import { CTR as GramCTR } from 'telegram/crypto/CTR';
import { AesCtrStream, igeDecrypt } from './fastAes.js';
import { startIgeWorkers, markExclusive } from './igeWorkerPool.js';

const WEBCRYPTO_MIN_BYTES = 4096;   // por debajo, el coste de la llamada asíncrona no compensa
const closeError = new Error('WebSocket was closed');

export function isFastCryptoEnabled() {
  try { return localStorage.getItem('tgvideo_fast_crypto') !== '0'; } catch (_) { return true; }
}

const subtle = (typeof crypto !== 'undefined' && crypto?.subtle) ? crypto.subtle : null;

function toBuffer(u8) {
  return Buffer.from(u8.buffer, u8.byteOffset, u8.length);
}

// ------------------------------------------------------------------------------------------------
// AES-CTR continuo con ruta WebCrypto para bloques grandes

class HybridCtr {
  constructor(key, iv, force = false) {
    this.js = new AesCtrStream(key, iv);
    this.force = force;          // solo para la autoverificación
    this.busy = null;            // descifrado WebCrypto en curso (el flujo es estrictamente secuencial)
    this.keyPromise = subtle
      ? subtle.importKey('raw', new Uint8Array(key), { name: 'AES-CTR' }, false, ['encrypt']).catch(() => null)
      : null;
  }

  /** Síncrono (escrituras y lecturas pequeñas). */
  encrypt(data) {
    return toBuffer(this.js.process(data));
  }

  /**
   * Asíncrono para lecturas grandes. El estado (contador y posición) se avanza YA, de forma síncrona,
   * así que el orden del flujo es correcto aunque el resultado llegue después.
   */
  async decryptAsync(data) {
    if (this.busy) await this.busy;
    const len = data.length;
    const useWc = this.keyPromise && len >= WEBCRYPTO_MIN_BYTES && (webCryptoOk === true || this.force);
    if (!useWc) return this.encrypt(data);
    const job = this._decryptWebCrypto(data);
    this.busy = job.then(() => {}, () => {});
    try { return await job; } finally { this.busy = null; }
  }

  /*
   * v0.9.93: una sola reserva de salida y sin copia final. Antes: relleno (1 MB) + resultado de WebCrypto
   * (1 MB) + otra copia para pegar delante los 0-15 bytes del bloque anterior (1 MB): tres búferes por
   * cada MB recibido. Ahora se empieza desde el bloque de keystream ACTUAL (contador - 1) con sus bytes ya
   * usados a cero delante; el resultado es una vista del búfer de WebCrypto que se salta ese hueco.
   */
  async _decryptWebCrypto(data) {
    const len = data.length;
    const st = this.js;
    const pre = st.used % 16;                       // bytes ya usados del bloque actual (0 = bloque nuevo)
    const counter = new Uint8Array(16);
    const dv = new DataView(counter.buffer);
    dv.setUint32(0, st.c0); dv.setUint32(4, st.c1); dv.setUint32(8, st.c2); dv.setUint32(12, st.c3);
    if (pre) decrementCounter(dv);                  // contador del bloque de keystream actual
    const total = pre + len;
    const blocks = Math.ceil(total / 16);
    const padded = new Uint8Array(blocks * 16);    // los ceros (hueco y relleno) devuelven keystream puro
    padded.set(data, pre);
    advanceCounter(st, blocks - (pre ? 1 : 0));    // el bloque actual ya estaba contado
    const tail = total % 16;
    st.used = tail ? tail : 16;
    let key;
    try { key = await this.keyPromise; } catch (_) { key = null; }
    let enc = null;
    if (key) {
      try {
        enc = new Uint8Array(await subtle.encrypt({ name: 'AES-CTR', counter, length: 128 }, key, padded));
      } catch (_) { enc = null; }
    }
    if (!enc) {
      // Sin WebCrypto: mismo resultado por la ruta JS con un flujo temporal desde ese contador
      enc = ctrFromCounter(st.K, counter, padded);
    }
    if (tail) {
      // Keystream del último bloque = cifrado XOR entrada (el relleno a cero ya es keystream puro)
      st.ks.set(enc.subarray(enc.length - 16));
      xorInto(st.ks, padded.subarray(padded.length - 16));
    }
    // Búfer nuevo y solo de este paquete: puede ir al Worker de IGE sin copiarlo (igeWorkerPool.js)
    return markExclusive(toBuffer(enc.subarray(pre, pre + len)));
  }
}

function decrementCounter(dv) {
  // Resta 1 al contador de 128 bits big-endian
  for (let o = 12; o >= 0; o -= 4) {
    const v = dv.getUint32(o);
    dv.setUint32(o, (v - 1) >>> 0);
    if (v !== 0) break;
  }
}

function xorInto(dst, src) { for (let i = 0; i < dst.length; i++) dst[i] ^= src[i]; }

function advanceCounter(st, n) {
  // Suma de 128 bits: n < 2^32
  const lo = st.c3 + n;
  st.c3 = lo >>> 0;
  let carry = lo > 0xFFFFFFFF ? 1 : 0;
  if (carry) { const v = st.c2 + 1; st.c2 = v >>> 0; carry = v > 0xFFFFFFFF ? 1 : 0; }
  if (carry) { const v = st.c1 + 1; st.c1 = v >>> 0; carry = v > 0xFFFFFFFF ? 1 : 0; }
  if (carry) st.c0 = (st.c0 + 1) >>> 0;
}

function ctrFromCounter(K, counter, data) {
  const tmp = Object.create(AesCtrStream.prototype);
  const dv = new DataView(counter.buffer, counter.byteOffset, 16);
  tmp.K = K; tmp.c0 = dv.getUint32(0); tmp.c1 = dv.getUint32(4); tmp.c2 = dv.getUint32(8); tmp.c3 = dv.getUint32(12);
  tmp.ks = new Uint8Array(16); tmp.used = 16;
  return tmp.process(data);
}

// ------------------------------------------------------------------------------------------------
// Capa ofuscada (misma lógica que ObfuscatedIO de GramJS, con el CTR rápido)

function randomBytes(n) {
  const b = new Uint8Array(n);
  for (let o = 0; o < n; o += 65536) crypto.getRandomValues(b.subarray(o, Math.min(n, o + 65536))); // límite de la API
  return b;
}

const BAD_PREFIXES = [[0x50, 0x56, 0x72, 0x47], [0x47, 0x45, 0x54], [0x50, 0x4f, 0x53, 0x54], [0xee, 0xee, 0xee, 0xee]];

class FastObfuscatedIO {
  constructor(connection) {
    this.header = undefined;
    this.connection = connection.socket;
    this._packetClass = connection.PacketCodecClass;
  }

  async initHeader() {
    let random;
    for (;;) {
      random = randomBytes(64);
      if (random[0] === 0xef) continue;
      if (random[4] === 0 && random[5] === 0 && random[6] === 0 && random[7] === 0) continue;
      if (BAD_PREFIXES.some(p => p.every((v, i) => random[i] === v))) continue;
      break;
    }
    const reversed = random.slice(8, 56).reverse();
    const encryptor = new HybridCtr(random.slice(8, 40), random.slice(40, 56));
    const decryptor = new HybridCtr(reversed.slice(0, 32), reversed.slice(32, 48));
    const header = new Uint8Array(64);
    header.set(random.subarray(0, 56), 0);
    header.set(this._packetClass.obfuscateTag, 56);
    header.set(random.subarray(60, 64), 60);
    const enc = encryptor.js.process(header);
    header.set(enc.subarray(56, 64), 56);
    this.header = toBuffer(header);
    this._encrypt = encryptor;
    this._decrypt = decryptor;
  }

  async read(n) {
    const data = await this.connection.readExactly(n);
    return this._decrypt.decryptAsync(data);
  }

  write(data) {
    this.connection.write(this._encrypt.encrypt(data));
  }
}

export class FastObfuscatedConnection extends ConnectionTCPObfuscated {
  constructor(...args) {
    super(...args);
    this.ObfuscatedIO = FastObfuscatedIO;
  }
}

// ------------------------------------------------------------------------------------------------
// WebSocket con cola de trozos (sin concatenaciones cuadráticas ni mutex global)

/*
 * v0.9.93: sockets abiertos ahora mismo. GramJS (PromisedWebSockets.connect) añade a window un aviso
 * «offline» POR CADA conexión y nunca lo quita: ese aviso retenía para siempre cada socket cerrado, con su
 * WebSocket y los datos que hubieran quedado en su cola (hasta varios MB por conexión). Con el reproductor
 * nativo la descarga no para y las conexiones se rehacen a menudo (pool paralelo, reconexiones), así que se
 * iban acumulando. Ahora hay un solo aviso para todos y cada socket sale de la lista al cerrarse.
 */
const liveSockets = new Set();
let offlineHooked = false;
let socketsCreated = 0;

function hookOffline() {
  if (offlineHooked || typeof window === 'undefined') return;
  offlineHooked = true;
  window.addEventListener('offline', () => {
    for (const sock of Array.from(liveSockets)) sock.close().catch(() => {});
  });
}

/** Sockets de Telegram abiertos y bytes recibidos aún sin leer (para el informe de salud). */
export function getSocketStats() {
  let queuedBytes = 0;
  for (const sock of liveSockets) queuedBytes += sock._avail || 0;
  return { open: liveSockets.size, queuedBytes, created: socketsCreated };
}

export class FastWebSockets extends PromisedWebSockets {
  constructor() {
    super();
    this._chunks = [];
    this._avail = 0;
  }

  async connect(port, ip, testServers = false) {
    const WS = typeof WebSocket !== 'undefined' ? WebSocket : null;
    this._chunks = [];
    this._avail = 0;
    if (!WS) return super.connect(port, ip, testServers);
    this._detach(this.client);
    this.closed = false;
    this.website = this.getWebSocketLink(ip, port, testServers);
    const client = new WS(this.website, 'binary');
    try { client.binaryType = 'arraybuffer'; } catch (_) {}
    this.client = client;
    socketsCreated++;
    liveSockets.add(this);
    hookOffline();
    return new Promise((resolve, reject) => {
      client.onopen = () => {
        this.receive();
        resolve(this);
      };
      client.onerror = (error) => {
        if (this.client === client && client.readyState !== 1) this._detach(client);
        reject(error);
      };
      client.onclose = () => {
        if (this.client === client) {
          this.closed = true;
          liveSockets.delete(this);
          this.resolveRead?.(false);
        }
        this._detach(client);
      };
    });
  }

  /** Suelta los manejadores del WebSocket (ya no retienen este objeto) y lo saca de la lista. */
  _detach(client) {
    if (client) {
      try { client.onmessage = null; client.onopen = null; client.onerror = null; } catch (_) {}
    }
    if (!client || client === this.client) liveSockets.delete(this);
  }

  async close() {
    const client = this.client;
    this.closed = true;
    liveSockets.delete(this);
    // Nadie va a leer ya lo que quede en cola (readExactly falla con el socket cerrado)
    this._chunks = [];
    this._avail = 0;
    if (client) {
      try { client.onmessage = null; } catch (_) {}
      try { client.close(); } catch (_) {}
    }
    this.resolveRead?.(false);
  }

  async _waitData() {
    while (!this._avail) {
      if (this.closed) throw closeError;
      // onmessage / onclose / offline llaman a resolveRead
      await new Promise((resolve) => { this.resolveRead = resolve; });
    }
    if (this.closed && !this._avail) throw closeError;
  }

  _take(max) {
    const first = this._chunks[0];
    if (first.length <= max) {
      this._chunks.shift();
      this._avail -= first.length;
      return first;
    }
    this._chunks[0] = first.subarray(max);
    this._avail -= max;
    return first.subarray(0, max);
  }

  async readExactly(number) {
    if (this.closed && this._avail < number) throw closeError;
    await this._waitData();
    // Caso habitual: el primer trozo ya trae todo lo pedido
    if (this._chunks[0].length >= number) return toBuffer(this._take(number));
    const out = new Uint8Array(number);
    let filled = 0;
    while (filled < number) {
      await this._waitData();
      const part = this._take(number - filled);
      out.set(part, filled);
      filled += part.length;
    }
    return toBuffer(out);
  }

  async read(number) {
    await this._waitData();
    return toBuffer(this._take(number));
  }

  async readAll() {
    await this._waitData();
    const out = new Uint8Array(this._avail);
    let o = 0;
    while (this._chunks.length) { const c = this._chunks.shift(); out.set(c, o); o += c.length; }
    this._avail = 0;
    return toBuffer(out);
  }

  async receive() {
    if (!this.client) return;
    try { this.client.binaryType = 'arraybuffer'; } catch (_) {}
    this.client.onmessage = async (message) => {
      let data = message.data;
      if (!(data instanceof ArrayBuffer)) {
        // Blob (si el navegador ignora binaryType): se respeta el orden encadenando las lecturas
        const prev = this._blobChain || Promise.resolve();
        const p = prev.then(() => new Response(data).arrayBuffer());
        this._blobChain = p.catch(() => {});
        try { data = await p; } catch (_) { return; }
      }
      if (this.closed) return;   // llega tras cerrar: nadie lo leerá
      const u8 = new Uint8Array(data);
      if (!u8.length) return;
      this._chunks.push(u8);
      this._avail += u8.length;
      this.resolveRead?.(true);
    };
  }
}

// ------------------------------------------------------------------------------------------------
// Verificación contra GramJS e instalación

let webCryptoOk = null;   // null = sin comprobar; false = WebCrypto da otro resultado → solo JS
let igeInstalled = false;

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function selfTestJs() {
  const key = Buffer.from(randomBytes(32));
  const iv = Buffer.from(randomBytes(16));
  const ref = new GramCTR(key, iv);
  const mine = new AesCtrStream(key, iv);
  for (const n of [1, 15, 16, 17, 100, 333, 1024]) {
    const d = Buffer.from(randomBytes(n));
    if (!equalBytes(ref.encrypt(d), mine.process(d))) return false;
  }
  const iv32 = Buffer.from(randomBytes(32));
  const blob = Buffer.from(randomBytes(16 * 37));
  return equalBytes(new IGE(key, iv32).decryptIge(blob), igeDecrypt(key, iv32, blob));
}

async function selfTestWebCrypto() {
  if (!subtle) return false;
  try {
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const ref = new AesCtrStream(key, iv);
    const mine = new HybridCtr(key, iv, true);
    for (const n of [7, 5000, 9, 70000, 3, 4096, 4111]) {
      const d = randomBytes(n);
      const a = ref.process(d);
      const b = await mine.decryptAsync(d);
      if (!equalBytes(a, b)) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function installFastIge() {
  if (igeInstalled) return;
  const original = IGE.prototype.decryptIge;
  IGE.prototype.decryptIge = function decryptIgeFast(cipherText) {
    // this.ige es el AES_IGE de @cryptography/aes: reutilizamos su clave ya expandida y su iv
    const inner = this.ige;
    const decKey = inner?.cipher?.decKey;
    const ivWords = inner?.iv;
    if (!decKey || !ivWords || ivWords.length !== 8) return original.call(this, cipherText);
    const iv = new Uint8Array(32);
    const dv = new DataView(iv.buffer);
    for (let i = 0; i < 8; i++) dv.setUint32(i * 4, ivWords[i]);
    return toBuffer(igeDecrypt(null, iv, cipherText, { dec: decKey }));
  };
  igeInstalled = true;
}

let installed = null;

/**
 * Opciones para new TelegramClient(...). Devuelve {} (transporte original de GramJS) si está desactivado
 * o si la verificación falla.
 */
export function fastTransportOptions() {
  if (!isFastCryptoEnabled() || typeof window === 'undefined' || typeof WebSocket === 'undefined') return {};
  if (installed === null) {
    let ok = false;
    try { ok = selfTestJs(); } catch (err) { console.warn('[fastCrypto] Verificación fallida:', err?.message || err); }
    installed = ok;
    if (ok) {
      installFastIge();
      // Bloques de archivo: IGE en Web Workers (en el Fire TV el hilo principal era el cuello de botella)
      startIgeWorkers();
      // WebCrypto se verifica en segundo plano; hasta entonces y si falla, la ruta JS (también rápida)
      webCryptoOk = false;
      selfTestWebCrypto().then((wc) => {
        webCryptoOk = wc;
        console.info(`[fastCrypto] Transporte rápido activo (CTR ${wc ? 'WebCrypto nativo' : 'JS optimizado'}, IGE optimizado).`);
      });
    } else {
      console.warn('[fastCrypto] Se usa el transporte original de GramJS.');
    }
  }
  return installed ? { connection: FastObfuscatedConnection, networkSocket: FastWebSockets } : {};
}
