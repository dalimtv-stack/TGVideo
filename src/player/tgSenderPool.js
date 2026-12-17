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
//
// v0.9.67 — causa real de los tirones: la conexión «compartida» del grupo es la que GramJS presta con
// client.getSender(dc). GramJS la DESCONECTA (o la reconecta si tiene bloques en vuelo) 30 s después
// de prestarla si nadie la vuelve a pedir. El grupo la pedía una sola vez y seguía mandándole bloques:
// cada ~30 s esos bloques se quedaban colgados hasta agotar el plazo (8 s o más) y el reproductor se
// quedaba sin datos. Ahora se vuelve a pedir antes de cada bloque (renueva el préstamo y reconecta si
// hace falta), y las conexiones extra desconectadas se descartan en vez de recibir bloques.
// Además, un FLOOD_WAIT de Telegram ya no cuenta como conexión rota.
//
// v0.9.79 — el temporizador de cierre de un grupo viejo (tras resetSenderPools o un grupo que se
// rehízo) podía borrar del mapa el grupo NUEVO del mismo DC: el siguiente bloque montaba otro grupo
// (4 conexiones nuevas, initConnection…) y el anterior quedaba sin cerrar. Ahora solo borra su propia
// entrada y un grupo cerrado no vuelve a programar nada. También expone el estado de las conexiones
// para Ajustes > Desarrollador > Estado Telegram (getSenderPoolStats / pingSenderPools).
//
// v0.9.89 — sin peticiones de respaldo durante 20 s después de que Telegram pida esperar (log del 17/12:
// duplicaban peticiones justo cuando Telegram estaba frenando). El límite común está en tgRateGate.js.
import bigInt from 'big-integer';
import { Api, utils } from 'telegram';
import { MTProtoSender } from 'telegram/network';
import { LAYER } from 'telegram/tl/AllTLObjects';
import { getLoadProfile } from '../settings/loadMode.js';
import { recentFlood } from './tgRateGate.js';

const POOL_SIZE = 4;              // conexiones por DC
const IDLE_CLOSE_MS = 60000;      // se cierran tras 1 min sin uso
const CONNECT_TIMEOUT_MS = 15000;

const pools = new WeakMap();      // client -> Map(dcId -> Promise<pool>)
const livePools = new Set();      // grupos abiertos ahora mismo (solo para el estado)

function tune() {
  try {
    const t = JSON.parse(localStorage.getItem('tgvideo_tune') || '{}') || {};
    const w = (typeof window !== 'undefined' && window.__tgTune) || {};
    const v = Number(w.connections ?? t.connections);
    if (Number.isFinite(v) && v >= 0) return Math.min(8, Math.floor(v));
  } catch (_) { /* sin localStorage */ }
  // Modo de carga del dispositivo (Ajustes > Reproducción)
  return Math.min(POOL_SIZE, getLoadProfile().connections);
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
  return { dcId, lanes, idleTimer: null, closed: false, entry: null, createdAt: Date.now(), hedgeCount: 0 };
}

function closePool(pool) {
  if (pool.closed) return;
  pool.closed = true;
  clearTimeout(pool.idleTimer);
  livePools.delete(pool);
  for (const l of pool.lanes) {
    if (!l.shared) l.sender.disconnect().catch(() => {});
  }
}

function scheduleClose(client, dcId, pool) {
  clearTimeout(pool.idleTimer);
  if (pool.closed) return;
  pool.idleTimer = setTimeout(() => {
    if (pool.closed) return;
    if (pool.lanes.some(l => l.busy > 0)) return scheduleClose(client, dcId, pool);
    // Solo se borra la entrada de ESTE grupo; si ya hay otro más nuevo para el DC, se deja.
    const map = pools.get(client);
    if (map && map.get(dcId) === pool.entry) map.delete(dcId);
    closePool(pool);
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
    const own = entry;
    entry.then((p) => { if (p) { p.entry = own; livePools.add(p); } });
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
    Promise.resolve(entry).then((pool) => { if (pool) closePool(pool); }).catch(() => {});
  }
}

// ---- Reparto, plazos adaptativos y petición de respaldo ----
// Antes: plazo fijo de 30 s y siempre la conexión menos cargada. Si una conexión se atascaba, sus
// bloques esperaban 30 s enteros y el reproductor se quedaba sin datos aunque las demás fueran bien.
// Ahora: (1) el plazo se adapta a la latencia real (8-30 s); (2) una conexión que agota el plazo queda
// «sospechosa» 20 s y no recibe bloques nuevos si hay otras; (3) si un bloque tarda mucho más de lo
// normal se pide también por otra conexión y se usa la respuesta que llegue antes.
const MIN_TIMEOUT_MS = 8000;
const SUSPECT_MS = 20000;
const MAX_HEDGES = 2;             // peticiones de respaldo simultáneas por DC

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** true si la conexión está cerrada (un send() sobre ella se queda en cola para siempre). */
function laneDisconnected(lane) {
  try {
    return typeof lane?.sender?.isConnected === 'function' && !lane.sender.isConnected() && !lane.sender.isConnecting;
  } catch (_) { return false; }
}

/** Segundos de un FLOOD_WAIT de Telegram («A wait of N seconds…» o FLOOD_WAIT_N); 0 si no lo es. */
export function floodWaitSeconds(err) {
  const sec = Number(err?.seconds);
  if (Number.isFinite(sec) && sec > 0) return sec;
  const txt = String(err?.errorMessage || err?.message || err || '');
  const m = /FLOOD_WAIT_(\d+)/i.exec(txt) || /wait of (\d+) seconds/i.exec(txt);
  return m ? Number(m[1]) : 0;
}

function pickLane(pool, exclude = null) {
  const t = Date.now();
  for (const l of pool.lanes) {
    // Una conexión extra cerrada no vuelve sola: se retira (la compartida se renueva al usarla).
    if (!l.shared && !l.dead && laneDisconnected(l)) {
      l.dead = true;
      l.sender.disconnect().catch(() => {});
    }
  }
  const live = pool.lanes.filter(l => !l.dead && l !== exclude);
  if (!live.length) return null;
  const good = live.filter(l => (l.suspectUntil || 0) <= t);
  const set = good.length ? good : live;
  return set.reduce((a, b) => (b.busy < a.busy ? b : a));
}

async function requestOnLane(client, info, pool, lane, offset, limit, timeoutMs) {
  lane.busy++;
  lane.sent = (lane.sent || 0) + 1;
  clearTimeout(pool.idleTimer);
  const t0 = Date.now();
  try {
    if (lane.shared) {
      // Renueva el préstamo de GramJS (evita que la cierre a los 30 s) y la reconecta si ya la cerró.
      const fresh = await withTimeout(client.getSender(info.dcId), CONNECT_TIMEOUT_MS, `sender DC ${info.dcId}`);
      if (fresh) lane.sender = fresh;
    }
    const res = await withTimeout(lane.sender.send(new Api.upload.GetFile({
      location: info.location, offset: bigInt(offset), limit,
    })), timeoutMs, `bloque en ${offset}`);
    lane.fails = 0;
    lane.suspectUntil = 0;
    const dt = Date.now() - t0;
    pool.lat = pool.lat ? pool.lat * 0.8 + dt * 0.2 : dt;
    if (res instanceof Api.upload.FileCdnRedirect) return null;   // CDN: lo resuelve GramJS
    return res?.bytes ? new Uint8Array(res.bytes) : new Uint8Array(0);
  } catch (err) {
    const msg = String(err?.errorMessage || err?.message || '');
    // FLOOD_WAIT: la conexión está bien, es Telegram pidiendo calma. No se penaliza.
    if (floodWaitSeconds(err) > 0) throw err;
    lane.fails++;
    if (/^Timeout/i.test(msg)) { lane.suspectUntil = Date.now() + SUSPECT_MS; lane.timeouts = (lane.timeouts || 0) + 1; }
    // Una conexión extra que falla 3 veces seguidas se retira; la compartida nunca.
    if (!lane.shared && lane.fails >= 3) {
      lane.dead = true;
      lane.sender.disconnect().catch(() => {});
    }
    if (/FILE_MIGRATE|FILE_REFERENCE|CDN/i.test(msg)) return null;  // casos especiales: ruta GramJS
    throw err;
  } finally {
    lane.busy--;
    scheduleClose(client, info.dcId, pool);
  }
}

/**
 * Descarga un bloque por la conexión más adecuada del grupo.
 * Devuelve null si no hay grupo disponible (el llamador usa entonces la ruta de GramJS).
 * @param {number} maxTimeoutMs plazo máximo; el real se adapta a la latencia observada
 */
export async function downloadChunkPooled(client, info, offset, limit, maxTimeoutMs = 30000) {
  const pool = await getPool(client, info.dcId);
  if (!pool) return null;
  const lane = pickLane(pool);
  if (!lane) return null;
  const lat = pool.lat || 3000;
  const timeoutMs = clamp(lat * 4 + 2000, MIN_TIMEOUT_MS, maxTimeoutMs);
  const hedgeAfter = clamp(lat * 2.5 + 1000, 2500, timeoutMs - 1000);
  pool.hedges = pool.hedges || 0;

  return new Promise((resolve, reject) => {
    let done = false;
    let pending = 0;
    let hedgeTimer = null;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(hedgeTimer); fn(v); };
    const run = (p) => {
      pending++;
      p.then((v) => finish(resolve, v), (err) => { pending--; if (pending === 0) finish(reject, err); });
    };
    run(requestOnLane(client, info, pool, lane, offset, limit, timeoutMs));
    if (pool.lanes.length > 1) {
      hedgeTimer = setTimeout(() => {
        if (done || pool.hedges >= MAX_HEDGES) return;
        // v0.9.89: si Telegram acaba de pedir calma, una petición duplicada solo provoca otra espera.
        if (recentFlood(client)) return;
        const other = pickLane(pool, lane);
        if (!other) return;
        pool.hedges++;
        pool.hedgeCount = (pool.hedgeCount || 0) + 1;
        const p = requestOnLane(client, info, pool, other, offset, limit, timeoutMs);
        p.finally(() => { pool.hedges--; }).catch(() => {});
        run(p);
      }, hedgeAfter);
    }
  });
}


// ---- Estado para Ajustes > Desarrollador > Estado Telegram ----

/** Foto del estado de las conexiones paralelas abiertas (sin tocar la red). */
export function getSenderPoolStats() {
  const t = Date.now();
  return [...livePools].filter(p => !p.closed).map(p => ({
    dcId: p.dcId,
    ageMs: t - (p.createdAt || t),
    latencyMs: Math.round(p.lat || 0),
    hedges: p.hedgeCount || 0,
    lanes: p.lanes.map((l, i) => ({
      n: i + 1,
      shared: !!l.shared,
      busy: l.busy,
      sent: l.sent || 0,
      fails: l.fails,
      timeouts: l.timeouts || 0,
      dead: !!l.dead,
      suspect: (l.suspectUntil || 0) > t,
      disconnected: laneDisconnected(l),
    })),
  }));
}

/** Mide el tiempo de respuesta de cada conexión abierta con un Ping de MTProto (máx. 5 s cada una). */
export async function pingSenderPools() {
  const out = [];
  await Promise.all([...livePools].filter(p => !p.closed).map(async (p) => {
    await Promise.all(p.lanes.map(async (l, i) => {
      if (l.dead) { out.push({ dcId: p.dcId, n: i + 1, ms: null, error: 'retirada' }); return; }
      const t0 = performance.now();
      try {
        await withTimeout(l.sender.send(new Api.Ping({ pingId: bigInt(Math.floor(Math.random() * 1e9)) })), 5000, 'ping');
        out.push({ dcId: p.dcId, n: i + 1, ms: Math.round(performance.now() - t0) });
      } catch (err) {
        out.push({ dcId: p.dcId, n: i + 1, ms: null, error: String(err?.message || err) });
      }
    }));
  }));
  return out.sort((a, b) => a.dcId - b.dcId || a.n - b.n);
}
