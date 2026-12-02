// src/player/tgDownloadPool.js
// Descarga de trozos de Telegram con varias conexiones en paralelo al mismo centro de datos (DC).
//
// Por qué existe: GramJS descarga todo por UNA sola conexión por DC y en trozos de 512 KB.
// Un remux 4K de 30 GB necesita 5-10 MB/s sostenidos y una sola conexión no llega: el reproductor
// vacía el búfer en ~3 s y se para ~2 s (el corte constante que se veía en los tres reproductores).
// Aquí se abren POOL_SIZE conexiones propias (como hace Telegram Desktop) y se piden trozos de 1 MB,
// el máximo que admite upload.getFile. Si algo falla, se recurre a la descarga clásica de GramJS.
import bigInt from 'big-integer';
import { Api, utils } from 'telegram';
import { ensureConnected, resetExportedSenders } from '../core/telegram.js';

export const TG_CHUNK = 1024 * 1024;   // 1 MB por petición (offset múltiplo de 1 MB: válido sin "precise")
const POOL_SIZE = 4;                   // conexiones de descarga simultáneas por DC
const CONNECT_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 20000;
const IDLE_CLOSE_MS = 60000;           // se cierran las conexiones tras 1 min sin descargar
const LEGACY_HALF = 512 * 1024;        // tamaño máximo que acepta iterDownload de GramJS

const pools = new WeakMap(); // client -> Map<dcId, pool>

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function getPool(client, dcId) {
  let byDc = pools.get(client);
  if (!byDc) { byDc = new Map(); pools.set(client, byDc); }
  let pool = byDc.get(dcId);
  if (!pool) {
    pool = { client, dcId, slots: new Array(POOL_SIZE).fill(null), load: new Array(POOL_SIZE).fill(0), warm: null, idle: null };
    byDc.set(dcId, pool);
  }
  return pool;
}

/** La primera vez se usa la conexión normal de GramJS para exportar la sesión a ese DC y guardar su clave. */
async function warmUp(pool) {
  if (!pool.warm) {
    pool.warm = pool.client.getSender(pool.dcId);
    pool.warm.catch(() => { pool.warm = null; });
  }
  await pool.warm;
}

async function connectSlot(pool) {
  await warmUp(pool);
  const { client, dcId } = pool;
  const sender = client._createExportedSender(dcId);
  sender._onConnectionBreak = undefined; // que una caída de esta conexión no cierre la de GramJS
  const connecting = client._connectSender(sender, dcId);
  try {
    return await withTimeout(connecting, CONNECT_TIMEOUT_MS, `conexión de descarga DC${dcId}`);
  } catch (e) {
    connecting.then((s) => s?.disconnect?.()).catch(() => {});
    throw e;
  }
}

function dropSlot(pool, i) {
  const p = pool.slots[i];
  pool.slots[i] = null;
  if (p) p.then((s) => s?.disconnect?.()).catch(() => {});
}

function closePool(pool) {
  for (let i = 0; i < POOL_SIZE; i++) dropSlot(pool, i);
}

function touch(pool) {
  clearTimeout(pool.idle);
  pool.idle = setTimeout(() => {
    if (pool.load.every((n) => n === 0)) closePool(pool);
  }, IDLE_CLOSE_MS);
}

function pickSlot(pool) {
  let best = 0;
  for (let i = 1; i < POOL_SIZE; i++) if (pool.load[i] < pool.load[best]) best = i;
  if (!pool.slots[best]) {
    const p = connectSlot(pool);
    pool.slots[best] = p;
    p.catch(() => { if (pool.slots[best] === p) pool.slots[best] = null; });
  }
  return best;
}

function toU8(bytes) {
  if (!bytes) return new Uint8Array(0);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Descarga el trozo idx (1 MB) usando el grupo de conexiones. */
async function downloadViaPool(client, media, idx) {
  const info = utils.getFileInfo(media);
  const dcId = info.dcId || client.session?.dcId;
  const pool = getPool(client, dcId);
  const i = pickSlot(pool);
  pool.load[i]++;
  touch(pool);
  try {
    const sender = await pool.slots[i];
    const req = new Api.upload.GetFile({ location: info.location, offset: bigInt(idx * TG_CHUNK), limit: TG_CHUNK });
    const res = await withTimeout(client.invokeWithSender(req, sender), REQUEST_TIMEOUT_MS, `trozo ${idx}`);
    if (!(res instanceof Api.upload.File)) throw new Error('Respuesta inesperada de Telegram (CDN)');
    return toU8(res.bytes);
  } catch (e) {
    dropSlot(pool, i); // esa conexión se rehace en la siguiente petición
    throw e;
  } finally {
    pool.load[i]--;
    touch(pool);
  }
}

/** Ruta clásica (una conexión, trozos de 512 KB): solo como respaldo. */
async function downloadViaGramJs(client, media, idx, fileSize) {
  const out = [];
  for await (const chunk of client.iterDownload({
    file: media,
    offset: bigInt(idx * TG_CHUNK),
    requestSize: LEGACY_HALF,
    limit: TG_CHUNK / LEGACY_HALF,
    fileSize: bigInt(fileSize),
  })) out.push(new Uint8Array(chunk));
  if (out.length === 1) return out[0];
  const total = out.reduce((n, c) => n + c.length, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of out) { merged.set(c, pos); pos += c.length; }
  return merged;
}

/**
 * Descarga resistente de un trozo de 1 MB: dos intentos por el grupo de conexiones y,
 * si fallan, uno por la ruta clásica de GramJS.
 * @param {{client:any, media:any, idx:number, fileSize:number, isClosed:()=>boolean, label?:string}} o
 */
export async function fetchTelegramChunk({ client, media, idx, fileSize, isClosed, label = 'stream' }) {
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (isClosed()) return new Uint8Array(0);
    try {
      if (typeof client.connected === 'boolean' && !client.connected) await ensureConnected(client);
      if (attempt < attempts) return await downloadViaPool(client, media, idx);
      await resetExportedSenders(client).catch(() => {});
      return await withTimeout(downloadViaGramJs(client, media, idx, fileSize), REQUEST_TIMEOUT_MS * 2, `trozo ${idx} (GramJS)`);
    } catch (err) {
      if (isClosed()) return new Uint8Array(0);
      console.warn(`[${label}] Error en trozo ${idx} (intento ${attempt}/${attempts}):`, err?.message || err);
      if (attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  return new Uint8Array(0);
}
