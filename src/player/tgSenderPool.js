// src/player/tgSenderPool.js
// Varias conexiones paralelas al centro de datos donde está el vídeo.
//
// Por qué: GramJS manda TODAS las descargas de un DC por una única conexión. Con 8 bloques en vuelo
// por esa conexión la latencia por bloque subía a 4-8 s y el total se quedaba en ~1 MB/s aunque la
// red diera 250 Mbps. Los clientes oficiales abren varias conexiones al mismo DC que comparten la
// misma clave de autorización; aquí se hace lo mismo y cada bloque va por la conexión menos cargada.
//
// Si algo falla al crear el grupo de conexiones, devuelve null y tgDownloadPool.js usa la ruta
// clásica de GramJS (iterDownload), así que nunca deja de reproducir por culpa de esto.
import bigInt from 'big-integer';
import { Api, utils } from 'telegram';
import { MTProtoSender } from 'telegram/network';
import { LAYER } from 'telegram/tl/AllTLObjects';

const POOL_SIZE = 4;              // conexiones por DC
const IDLE_CLOSE_MS = 60000;      // se cierran tras 1 min sin uso
const CONNECT_TIMEOUT_MS = 15000;

const pools = new WeakMap();      // client -> Map(dcId -> pool)

function tune() {
  try {
    const t = JSON.parse(localStorage.getItem('tgvideo_tune') || '{}') || {};
    const w = (typeof window !== 'undefined' && window.__tgTune) || {};
    const v = Number(w.connections ?? t.connections);
    if (Number.isFinite(v) && v >= 0) return Math.min(8, Math.floor(v));
  } catch (_) { /* sin localStorage */ }
  return POOL_SIZE;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Datos de localización del archivo (DC, InputFileLocation) a partir del media del mensaje. */
export function fileInfoOf(media) {
  try {
    const info = utils.getFileInfo(media);
    if (!info?.location || !info?.dcId) return null;
    return info;
  } catch (_) {
    return null;
  }
}

async function openSender(client, dcId, authKey) {
  const dc = await client.getDC(dcId, true);
  const sender = new MTProtoSender(authKey, {
    logger: client._log,
    dcId,
    retries: 2,
    delay: 1000,
    autoReconnect: true,
    connectTimeout: client._timeout,
    authKeyCallback: () => {},           // nunca toca la sesión guardada
    isMainSender: false,
    onConnectionBreak: () => {},         // un corte aquí no debe tirar la conexión compartida de GramJS
    client,
    securityChecks: client._securityChecks,
    _exportedSenderPromises: new Map(),
    reconnectRetries: client._reconnectRetries ?? 5,
  });
  const ok = await withTimeout(sender.connect(new client._connection({
    ip: dc.ipAddress, port: dc.port, dcId, loggers: client._log,
    proxy: client._proxy, testServers: client.testServers, socket: client.networkSocket,
  }), false), CONNECT_TIMEOUT_MS, `conexión extra DC ${dcId}`);
  if (ok === false) throw new Error(`No se pudo abrir conexión extra con DC ${dcId}`);
  // Sesión nueva: presentarse con la misma capa e identidad que el cliente principal.
  const ir = client._initRequest;
  try {
    await withTimeout(sender.send(new Api.InvokeWithLayer({
      layer: LAYER,
      query: new Api.InitConnection({
        apiId: ir.apiId, deviceModel: ir.deviceModel, systemVersion: ir.systemVersion,
        appVersion: ir.appVersion, langCode: ir.langCode, langPack: '', systemLangCode: ir.systemLangCode,
        query: new Api.help.GetNearestDc(),
      }),
    })), CONNECT_TIMEOUT_MS, 'initConnection');
  } catch (err) {
    try { await sender.disconnect(); } catch (_) {}
    throw err;
  }
  return { sender, busy: 0, fails: 0, dead: false };
}

async function buildPool(client, dcId) {
  const size = tune();
  if (size <= 1) return null;
  // La conexión de descarga de GramJS ya está autorizada en este DC: su clave sirve para las demás.
  const base = await withTimeout(client.getSender(dcId), CONNECT_TIMEOUT_MS, `sender DC ${dcId}`);
  const authKey = base?.authKey;
  if (!authKey || !authKey.getKey?.()) return null;
  const lanes = [{ sender: base, busy: 0, fails: 0, dead: false, shared: true }];
  const extra = await Promise.allSettled(Array.from({ length: size - 1 }, () => openSender(client, dcId, authKey)));
  for (const r of extra) {
    if (r.status === 'fulfilled') lanes.push(r.value);
    else console.warn(`[tgSenderPool] Conexión extra con DC ${dcId} no disponible:`, r.reason?.message || r.reason);
  }
  console.info(`[tgSenderPool] DC ${dcId}: ${lanes.length} conexiones de descarga en paralelo.`);
  return { lanes, idleTimer: null };
}

function scheduleClose(client, dcId, pool) {
  clearTimeout(pool.idleTimer);
  pool.idleTimer = setTimeout(() => {
    if (pool.lanes.some(l => l.busy > 0)) return scheduleClose(client, dcId, pool);
    pools.get(client)?.delete(dcId);
    for (const l of pool.lanes) {
      if (!l.shared) l.sender.disconnect().catch(() => {});
    }
  }, IDLE_CLOSE_MS);
}

async function getPool(client, dcId) {
  let map = pools.get(client);
  if (!map) { map = new Map(); pools.set(client, map); }
  let entry = map.get(dcId);
  if (!entry) {
    entry = buildPool(client, dcId).catch((err) => {
      console.warn(`[tgSenderPool] Sin conexiones paralelas para DC ${dcId}:`, err?.message || err);
      return null;
    });
    map.set(dcId, entry);
    // Si no se pudo montar, se vuelve a intentar pasado un rato y no en cada bloque.
    entry.then((p) => { if (!p) setTimeout(() => { if (map.get(dcId) === entry) map.delete(dcId); }, 30000); });
  }
  return entry;
}

/** Cierra todas las conexiones extra (al cambiar de cuenta o rehacer la conexión). */
export function resetSenderPools(client) {
  const map = pools.get(client);
  if (!map) return;
  pools.delete(client);
  for (const entry of map.values()) {
    Promise.resolve(entry).then((pool) => {
      if (!pool) return;
      clearTimeout(pool.idleTimer);
      for (const l of pool.lanes) if (!l.shared) l.sender.disconnect().catch(() => {});
    }).catch(() => {});
  }
}

/**
 * Descarga un bloque por la conexión menos cargada del grupo.
 * Devuelve null si no hay grupo disponible (el llamador usa entonces la ruta de GramJS).
 */
export async function downloadChunkPooled(client, info, offset, limit, timeoutMs) {
  const pool = await getPool(client, info.dcId);
  if (!pool) return null;
  const live = pool.lanes.filter(l => !l.dead);
  if (!live.length) return null;
  const lane = live.reduce((a, b) => (b.busy < a.busy ? b : a));
  lane.busy++;
  clearTimeout(pool.idleTimer);
  try {
    const res = await withTimeout(lane.sender.send(new Api.upload.GetFile({
      location: info.location, offset: bigInt(offset), limit,
    })), timeoutMs, `bloque en ${offset}`);
    lane.fails = 0;
    if (res instanceof Api.upload.FileCdnRedirect) return null;   // CDN: lo resuelve GramJS
    return res?.bytes ? new Uint8Array(res.bytes) : new Uint8Array(0);
  } catch (err) {
    lane.fails++;
    // Una conexión extra que falla 3 veces seguidas se retira; la compartida nunca.
    if (!lane.shared && lane.fails >= 3) {
      lane.dead = true;
      lane.sender.disconnect().catch(() => {});
    }
    const msg = String(err?.errorMessage || err?.message || '');
    if (/FILE_MIGRATE|FILE_REFERENCE|CDN/i.test(msg)) return null;  // casos especiales: ruta GramJS
    throw err;
  } finally {
    lane.busy--;
    scheduleClose(client, info.dcId, pool);
  }
}
