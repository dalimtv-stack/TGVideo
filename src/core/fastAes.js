// src/core/fastAes.js
// AES-256 rápido en JavaScript puro para el transporte de Telegram (GramJS).
//
// Por qué existe: GramJS descifra CADA byte recibido dos veces en el hilo principal:
//  1. AES-256-CTR de la capa "ofuscada" del WebSocket (crypto/CTR.js). Su implementación procesa byte a
//     byte y crea varios Buffer por cada bloque de 16 bytes: ~10 MB/s en un PC y ~1 MB/s en un Fire TV.
//     Ese era el techo de ~1,1 MB/s de la reproducción, aunque hubiera 4 conexiones y red de sobra.
//  2. AES-256-IGE del propio MTProto (crypto/IGE.js), que además convierte el resultado con un bucle
//     de writeUInt32BE.
// Aquí ambos modos trabajan por bloques con tablas T, sin crear objetos por bloque, y escriben los bytes
// directamente en el búfer de salida. El resultado es idéntico byte a byte (se verifica al instalarlo).

const S = new Uint8Array(256);
const Si = new Uint8Array(256);
const T1 = new Uint32Array(256), T2 = new Uint32Array(256), T3 = new Uint32Array(256), T4 = new Uint32Array(256);
const T5 = new Uint32Array(256), T6 = new Uint32Array(256), T7 = new Uint32Array(256), T8 = new Uint32Array(256);

(function computeTables() {
  const d = new Uint8Array(256);
  const t = new Uint8Array(256);
  let x2, x4, x8, s, tEnc, tDec, x = 0, xInv = 0;
  for (let i = 0; i < 256; i++) { d[i] = (i << 1) ^ ((i >> 7) * 283); t[d[i] ^ i] = i; }
  for (; !S[x]; x ^= x2 || 1) {
    s = xInv ^ (xInv << 1) ^ (xInv << 2) ^ (xInv << 3) ^ (xInv << 4);
    s = (s >> 8) ^ (s & 255) ^ 99;
    S[x] = s; Si[s] = x;
    x8 = d[x4 = d[x2 = d[x]]];
    tDec = (x8 * 0x1010101) ^ (x4 * 0x10001) ^ (x2 * 0x101) ^ (x * 0x1010100);
    tEnc = (d[s] * 0x101) ^ (s * 0x1010100);
    T1[x] = tEnc = (tEnc << 24) ^ (tEnc >>> 8);
    T2[x] = tEnc = (tEnc << 24) ^ (tEnc >>> 8);
    T3[x] = tEnc = (tEnc << 24) ^ (tEnc >>> 8);
    T4[x] = tEnc = (tEnc << 24) ^ (tEnc >>> 8);
    T5[s] = tDec = (tDec << 24) ^ (tDec >>> 8);
    T6[s] = tDec = (tDec << 24) ^ (tDec >>> 8);
    T7[s] = tDec = (tDec << 24) ^ (tDec >>> 8);
    T8[s] = tDec = (tDec << 24) ^ (tDec >>> 8);
    xInv = t[xInv] || 1;
  }
})();

function readU32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function writeU32(b, o, v) { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }

/** Expande una clave de 16/24/32 bytes. Devuelve { enc, dec } (Uint32Array). */
export function expandKey(keyBytes) {
  const n = keyBytes.length / 4;
  if (n !== 4 && n !== 6 && n !== 8) throw new Error('Invalid key size');
  const total = 4 * n + 28;
  const enc = new Uint32Array(total);
  const dec = new Uint32Array(total);
  for (let i = 0; i < n; i++) enc[i] = readU32(keyBytes, i * 4);
  let rcon = 1, tmp, i = n;
  for (; i < total; i++) {
    tmp = enc[i - 1];
    if (i % n === 0 || (n === 8 && i % n === 4)) {
      tmp = (S[tmp >>> 24] << 24) ^ (S[(tmp >> 16) & 255] << 16) ^ (S[(tmp >> 8) & 255] << 8) ^ S[tmp & 255];
      if (i % n === 0) {
        tmp = (tmp << 8) ^ (tmp >>> 24) ^ (rcon << 24);
        rcon = (rcon << 1) ^ ((rcon >> 7) * 283);
      }
    }
    enc[i] = enc[i - n] ^ tmp;
  }
  for (let j = 0; i; j++, i--) {
    tmp = enc[j & 3 ? i : i - 4];
    dec[j] = (i <= 4 || j < 4) ? tmp
      : (T5[S[tmp >>> 24]] ^ T6[S[(tmp >> 16) & 255]] ^ T7[S[(tmp >> 8) & 255]] ^ T8[S[tmp & 255]]);
  }
  return { enc, dec };
}

// Resultado de un bloque (evita crear arrays): se leen o0..o3 tras llamar a encBlock/decBlock
let o0 = 0, o1 = 0, o2 = 0, o3 = 0;

function encBlock(K, m0, m1, m2, m3) {
  let a = m0 ^ K[0], b = m1 ^ K[1], c = m2 ^ K[2], d = m3 ^ K[3];
  const rounds = K.length / 4 - 2;
  let k = 4, a2, b2, c2;
  for (let r = 0; r < rounds; r++) {
    a2 = T1[a >>> 24] ^ T2[(b >> 16) & 255] ^ T3[(c >> 8) & 255] ^ T4[d & 255] ^ K[k];
    b2 = T1[b >>> 24] ^ T2[(c >> 16) & 255] ^ T3[(d >> 8) & 255] ^ T4[a & 255] ^ K[k + 1];
    c2 = T1[c >>> 24] ^ T2[(d >> 16) & 255] ^ T3[(a >> 8) & 255] ^ T4[b & 255] ^ K[k + 2];
    d = T1[d >>> 24] ^ T2[(a >> 16) & 255] ^ T3[(b >> 8) & 255] ^ T4[c & 255] ^ K[k + 3];
    a = a2; b = b2; c = c2; k += 4;
  }
  o0 = ((S[a >>> 24] << 24) ^ (S[(b >> 16) & 255] << 16) ^ (S[(c >> 8) & 255] << 8) ^ S[d & 255] ^ K[k]) >>> 0;
  o1 = ((S[b >>> 24] << 24) ^ (S[(c >> 16) & 255] << 16) ^ (S[(d >> 8) & 255] << 8) ^ S[a & 255] ^ K[k + 1]) >>> 0;
  o2 = ((S[c >>> 24] << 24) ^ (S[(d >> 16) & 255] << 16) ^ (S[(a >> 8) & 255] << 8) ^ S[b & 255] ^ K[k + 2]) >>> 0;
  o3 = ((S[d >>> 24] << 24) ^ (S[(a >> 16) & 255] << 16) ^ (S[(b >> 8) & 255] << 8) ^ S[c & 255] ^ K[k + 3]) >>> 0;
}

function decBlock(K, m0, m1, m2, m3) {
  // Mismo orden de palabras que @cryptography/aes (a=m0, b=m3, c=m2, d=m1)
  let a = m0 ^ K[0], b = m3 ^ K[1], c = m2 ^ K[2], d = m1 ^ K[3];
  const rounds = K.length / 4 - 2;
  let k = 4, a2, b2, c2;
  for (let r = 0; r < rounds; r++) {
    a2 = T5[a >>> 24] ^ T6[(b >> 16) & 255] ^ T7[(c >> 8) & 255] ^ T8[d & 255] ^ K[k];
    b2 = T5[b >>> 24] ^ T6[(c >> 16) & 255] ^ T7[(d >> 8) & 255] ^ T8[a & 255] ^ K[k + 1];
    c2 = T5[c >>> 24] ^ T6[(d >> 16) & 255] ^ T7[(a >> 8) & 255] ^ T8[b & 255] ^ K[k + 2];
    d = T5[d >>> 24] ^ T6[(a >> 16) & 255] ^ T7[(b >> 8) & 255] ^ T8[c & 255] ^ K[k + 3];
    a = a2; b = b2; c = c2; k += 4;
  }
  // out[3 & -i] para i = 0..3 → índices 0, 3, 2, 1
  o0 = ((Si[a >>> 24] << 24) ^ (Si[(b >> 16) & 255] << 16) ^ (Si[(c >> 8) & 255] << 8) ^ Si[d & 255] ^ K[k]) >>> 0;
  o3 = ((Si[b >>> 24] << 24) ^ (Si[(c >> 16) & 255] << 16) ^ (Si[(d >> 8) & 255] << 8) ^ Si[a & 255] ^ K[k + 1]) >>> 0;
  o2 = ((Si[c >>> 24] << 24) ^ (Si[(d >> 16) & 255] << 16) ^ (Si[(a >> 8) & 255] << 8) ^ Si[b & 255] ^ K[k + 2]) >>> 0;
  o1 = ((Si[d >>> 24] << 24) ^ (Si[(a >> 16) & 255] << 16) ^ (Si[(b >> 8) & 255] << 8) ^ Si[c & 255] ^ K[k + 3]) >>> 0;
}

/**
 * AES-CTR con flujo continuo (como crypto/CTR.js de GramJS): cada llamada sigue donde acabó la anterior.
 * process(data) devuelve un Uint8Array nuevo con el resultado.
 */
export class AesCtrStream {
  constructor(key, iv) {
    this.K = expandKey(key).enc;
    this.c0 = readU32(iv, 0); this.c1 = readU32(iv, 4); this.c2 = readU32(iv, 8); this.c3 = readU32(iv, 12);
    this.ks = new Uint8Array(16);
    this.used = 16; // bytes de keystream ya consumidos del bloque actual
  }

  _nextBlock() {
    encBlock(this.K, this.c0, this.c1, this.c2, this.c3);
    // Contador de 128 bits big-endian
    this.c3 = (this.c3 + 1) >>> 0;
    if (this.c3 === 0) {
      this.c2 = (this.c2 + 1) >>> 0;
      if (this.c2 === 0) { this.c1 = (this.c1 + 1) >>> 0; if (this.c1 === 0) this.c0 = (this.c0 + 1) >>> 0; }
    }
  }

  process(data) {
    const len = data.length;
    const out = new Uint8Array(len);
    let i = 0;
    const ks = this.ks;
    // Restos del bloque anterior
    while (this.used < 16 && i < len) { out[i] = data[i] ^ ks[this.used++]; i++; }
    // Bloques completos
    while (len - i >= 16) {
      this._nextBlock();
      out[i] = data[i] ^ (o0 >>> 24); out[i + 1] = data[i + 1] ^ ((o0 >>> 16) & 255); out[i + 2] = data[i + 2] ^ ((o0 >>> 8) & 255); out[i + 3] = data[i + 3] ^ (o0 & 255);
      out[i + 4] = data[i + 4] ^ (o1 >>> 24); out[i + 5] = data[i + 5] ^ ((o1 >>> 16) & 255); out[i + 6] = data[i + 6] ^ ((o1 >>> 8) & 255); out[i + 7] = data[i + 7] ^ (o1 & 255);
      out[i + 8] = data[i + 8] ^ (o2 >>> 24); out[i + 9] = data[i + 9] ^ ((o2 >>> 16) & 255); out[i + 10] = data[i + 10] ^ ((o2 >>> 8) & 255); out[i + 11] = data[i + 11] ^ (o2 & 255);
      out[i + 12] = data[i + 12] ^ (o3 >>> 24); out[i + 13] = data[i + 13] ^ ((o3 >>> 16) & 255); out[i + 14] = data[i + 14] ^ ((o3 >>> 8) & 255); out[i + 15] = data[i + 15] ^ (o3 & 255);
      i += 16;
    }
    // Cola: se genera un bloque y se guarda lo que sobre
    if (i < len) {
      this._nextBlock();
      writeU32(ks, 0, o0); writeU32(ks, 4, o1); writeU32(ks, 8, o2); writeU32(ks, 12, o3);
      this.used = 0;
      while (i < len) { out[i] = data[i] ^ ks[this.used++]; i++; }
    }
    return out;
  }
}

/**
 * AES-256-IGE (descifrado) con la misma convención que GramJS: iv de 32 bytes (x0 = iv[0..16],
 * y0 = iv[16..32]). Devuelve un Uint8Array con el texto en claro (longitud múltiplo de 16).
 */
export function igeDecrypt(key, iv, data, expanded = null, into = null) {
  const D = (expanded || expandKey(key)).dec;
  const len = data.length - (data.length % 16);
  // into (v0.9.93): destino propio; puede ser el mismo `data` (descifrado en el sitio): cada bloque se lee
  // entero antes de escribir su resultado en la misma posición.
  const out = into || new Uint8Array(len);
  let px0 = readU32(iv, 0), px1 = readU32(iv, 4), px2 = readU32(iv, 8), px3 = readU32(iv, 12);   // x anterior (cifrado)
  let py0 = readU32(iv, 16), py1 = readU32(iv, 20), py2 = readU32(iv, 24), py3 = readU32(iv, 28); // y anterior (claro)
  for (let i = 0; i < len; i += 16) {
    const x0 = readU32(data, i), x1 = readU32(data, i + 4), x2 = readU32(data, i + 8), x3 = readU32(data, i + 12);
    decBlock(D, x0 ^ py0, x1 ^ py1, x2 ^ py2, x3 ^ py3);
    py0 = (o0 ^ px0) >>> 0; py1 = (o1 ^ px1) >>> 0; py2 = (o2 ^ px2) >>> 0; py3 = (o3 ^ px3) >>> 0;
    writeU32(out, i, py0); writeU32(out, i + 4, py1); writeU32(out, i + 8, py2); writeU32(out, i + 12, py3);
    px0 = x0; px1 = x1; px2 = x2; px3 = x3;
  }
  return out;
}
