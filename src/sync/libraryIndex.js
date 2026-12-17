// src/sync/libraryIndex.js
/**
 * Índice compartido de la videoteca entre dispositivos.
 *
 * - Un archivo por canal de vídeo en el canal privado «Videoteca::TGVideo::tgstorage»:
 *     idx_<idCanal>_<últimoMensaje>_<hash8>.json.gz
 *   El nombre ya dice si está al día, así que con un solo listado se sabe qué ha cambiado
 *   sin descargar nada y sin un «manifiesto» que dos equipos puedan pisarse.
 * - El índice es solo una CACHÉ: la verdad sigue estando en los captions de cada archivo y en
 *   las identificaciones manuales (metadata_overrides). Cualquier índice se puede rehacer, y dos
 *   equipos que generan el de un mismo canal obtienen el mismo resultado.
 * - Sincronización a tres bandas por canal (local / remoto / último sincronizado):
 *     · solo cambió lo remoto  → se adopta
 *     · solo cambió lo local   → se publica
 *     · cambiaron los dos      → se unen (archivos por id de mensaje, gana la edición más
 *                                reciente; metadatos: gana lo remoto y se añaden los locales)
 * - Va en un canal propio y no en «Perfiles» para no desplazar los JSON de perfiles del listado.
 * - Los vídeos borrados se recuerdan por id de mensaje («gone»). Así, al unir con un equipo que
 *   aún tenía el vídeo, no reaparece. Telegram no reutiliza ids de mensaje, así que es seguro.
 * - No hay comprobaciones en segundo plano: los borrados se detectan con «Actualizar biblioteca»
 *   completo o al fallar la reproducción de un vídeo (se revisa solo su canal, channelRecheck.js).
 */
import { Api } from 'telegram';
import { compactFile, expandFile, applyNumberedSeries } from '../library/fileRecord.js';
import { timeoutWhenNotPlaying } from '../core/playbackGate.js';

export const INDEX_CHANNEL_TITLE = 'Videoteca::TGVideo::tgstorage';
const CH_KEY = 'tgvideo_index_channel_v1';
const STATE_KEY = 'tgvideo_index_state_v1';
const LEGACY_VERIFY_KEY = 'tgvideo_index_verify_v1';
const GONE_MAX = 2000;
const FILE_RE = /^idx_(-?\d+)_(\d+)_([0-9a-f]{8})\.json(\.gz)?$/;
const UPLOAD_PAUSE_MS = 1500;
// Publicación pendiente: si la app se cierra antes de publicar (en la TV es habitual cerrar a los pocos
// segundos), el siguiente arranque sin novedades la retoma sin volver a montar la biblioteca.
const PUBLISH_PENDING_KEY = 'tgvideo_index_publish_pending_v1';
// Diario de captions editados desde la app (localStorage, sobrevive a cerrar la app). Hasta que el índice
// publicado los contiene, se vuelven a aplicar sobre la biblioteca local cada vez que se guarda o se
// une con el índice remoto. Antes, la edición solo vivía en la copia local en memoria: un guardado que
// había leído la biblioteca antes de la edición (carga en segundo plano, guardado de fichas) la pisaba,
// el escaneo incremental nunca la volvía a ver (el último mensaje del canal no cambia al editar) y el
// índice compartido seguía con el caption antiguo en todos los equipos.
const EDIT_JOURNAL_KEY = 'tgvideo_caption_edits_v1';
const EDIT_JOURNAL_MAX_AGE = 30 * 86400;

let deps = null; // { getClient, peerOf, kv, libKey }
let indexChannel = readJSON(CH_KEY, null);
let dialogsComplete = false;
let remoteCache = null;
let remoteCacheAt = 0;
let publishTimer = null;
let publishing = null;
const pendingEdits = new Map();
let editTimer = null;
// Portadas de deportes (sports/sportsArtSync.js): su JSON vive en este mismo canal y se detecta con
// el listado que ya se hace aquí, sin peticiones nuevas en el arranque.
const SPORTS_ART_RE = /^portadas_deportes_(\d+)\.json$/;
let sportsArtListener = null;
let lastSportsArt = null;
export function setSportsArtFileListener(fn) {
  sportsArtListener = typeof fn === 'function' ? fn : null;
  if (sportsArtListener && lastSportsArt) sportsArtListener(lastSportsArt);
}

// ───────────────────────── utilidades ─────────────────────────
function readJSON(key, def) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : def; } catch (_) { return def; }
}
function writeJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
function floodSeconds(err) {
  const m = /FLOOD_WAIT_(\d+)/.exec(String(err?.errorMessage || err?.message || err || ''));
  return m ? Number(m[1]) : (err?.seconds ? Number(err.seconds) : 0);
}

/** JSON con claves ordenadas: el mismo contenido da el mismo texto en todos los equipos. */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
function fnv8(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
async function gzip(str) {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function gunzip(bytes) {
  if (typeof DecompressionStream === 'undefined') return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/** Solo canales de vídeo propios (no externos ni virtuales). */
function isIndexableEntry(chId, entry) {
  return /^-?\d+$/.test(String(chId)) && /::tgstorage$/i.test(String(entry?.title || '')) && Array.isArray(entry?.files);
}

// ───────────────────────── contenido de un canal ─────────────────────────
export function channelPayload(chId, entry, metadataMap = {}) {
  const id = String(chId);
  const files = (entry?.files || []).map(compactFile).sort((a, b) => b.m - a.m);
  const meta = {};
  for (const [k, v] of Object.entries(metadataMap || {})) {
    if (v && (k === id || k.startsWith(id + ':') || k.startsWith(id + '#'))) meta[k] = v;
  }
  const p = { v: 1, id, title: entry?.title || '', top: Number(entry?.top) || 0, files, meta };
  if (Array.isArray(entry?.gone) && entry.gone.length) p.g = entry.gone.slice();
  return p;
}

// ───────────────────────── vídeos borrados («gone») ─────────────────────────
function goneSet(...lists) {
  const set = new Set();
  for (const l of lists) for (const id of (Array.isArray(l) ? l : [])) { const n = Number(id); if (n > 0) set.add(n); }
  return set;
}
function goneList(set) {
  return [...set].sort((a, b) => b - a).slice(0, GONE_MAX);
}
function fileIds(f) {
  const ids = [Number(f?.messageId)];
  if (Array.isArray(f?.partIds)) for (const id of f.partIds) ids.push(Number(id));
  return ids.filter(n => n > 0);
}

/**
 * Anota en `next` los vídeos que estaban en `prev` y ya no están (además de los ya anotados).
 * Llamar SOLO tras un escaneo completo del canal: un escaneo incremental no ve borrados.
 */
export function markRemoved(prev, next) {
  if (!next) return [];
  const now = new Set();
  for (const f of (next.files || [])) for (const id of fileIds(f)) now.add(id);
  const removed = [];
  for (const f of (prev?.files || [])) {
    const id = Number(f?.messageId);
    if (id > 0 && !now.has(id)) removed.push(id);
  }
  const set = goneSet(prev?.gone, next.gone, removed);
  for (const id of now) set.delete(id);
  if (set.size) next.gone = goneList(set); else delete next.gone;
  return removed;
}

/** Igual que markRemoved para toda la caché tras «Actualizar biblioteca» completo. */
export function markRemovedAll(prevCache, nextCache) {
  if (!prevCache || !nextCache) return;
  for (const [chId, next] of Object.entries(nextCache)) {
    const prev = prevCache[chId];
    // Canal vacío tras un escaneo completo = casi siempre un escaneo fallido: no se anota nada.
    if (prev && next && Array.isArray(next.files) && next.files.length) markRemoved(prev, next);
  }
}

// Campos de metadatos que cambian solos con el tiempo (puntuaciones de IMDb/TMDB, votos, popularidad).
// Antes formaban parte del hash: cada equipo que volvía a consultar TMDB obtenía otra puntuación, su
// índice «cambiaba», lo publicaba, y el otro equipo descargaba y unía de nuevo TODOS los canales en cada
// arranque (log del 07/12: 47 canales descargados al abrir la app en el Fire TV sin ninguna novedad).
// Siguen viajando en el índice; solo dejan de contar para decidir si algo ha cambiado.
const VOLATILE_META = new Set(['rating', 'imdbRating', 'tmdbRating', 'hasImdbRating', 'vote', 'likes',
  'popularity', 'vote_average', 'vote_count', 'voteAverage', 'voteCount']);

function stableMeta(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) { out[k] = v; continue; }
    const clean = {};
    for (const [f, fv] of Object.entries(v)) if (!VOLATILE_META.has(f)) clean[f] = fv;
    out[k] = clean;
  }
  return out;
}

/** Hash del contenido. La fecha de edición y las puntuaciones no cuentan. */
export function payloadHash(p) {
  const files = p.files.map(({ e, ...rest }) => rest);
  return fnv8(stableStringify({ title: p.title, top: p.top, files, meta: stableMeta(p.meta) }));
}

/** Integra un índice remoto en el objeto de biblioteca local (library_v2). */
export function mergeShard(obj, ch, p, localChanged) {
  const chId = String(ch.id);
  const entry = obj.cache[chId];
  let files;
  let top = Number(p.top) || 0;
  if (!entry?.files?.length || !localChanged) {
    files = p.files.map(c => expandFile(ch, c));
  } else {
    const byId = new Map(p.files.map(c => [Number(c.m), expandFile(ch, c)]));
    for (const f of entry.files) {
      const id = Number(f.messageId);
      const r = byId.get(id);
      if (!r || (Number(f.editDate) || 0) > (Number(r.editDate) || 0)) byId.set(id, { ...f, channel: ch });
    }
    files = [...byId.values()];
    top = Math.max(top, Number(entry.top) || 0);
  }
  // Lo borrado en cualquiera de los dos equipos no vuelve a aparecer al unir.
  const gone = goneSet(entry?.gone, p.g);
  if (gone.size) files = files.filter(f => !gone.has(Number(f.messageId)));
  files.sort((a, b) => Number(b.messageId) - Number(a.messageId));
  applyNumberedSeries(ch, files);
  obj.cache[chId] = { top, title: entry?.title || p.title || ch.title, files };
  if (gone.size) obj.cache[chId].gone = goneList(gone);
  obj.metadataMap = obj.metadataMap || {};
  for (const [k, v] of Object.entries(p.meta || {})) obj.metadataMap[k] = v;
}

// ───────────────────────── canal del índice ─────────────────────────
export function initLibraryIndex(d) {
  deps = d;
  try { localStorage.removeItem(LEGACY_VERIFY_KEY); } catch (_) {}
}

/** loadLibrary() avisa de cada diálogo: así el canal del índice se encuentra sin pedir nada más. */
export function noteDialogEntity(entity) {
  if (!entity || entity.title !== INDEX_CHANNEL_TITLE || entity.left === true) return;
  if (entity.className !== 'Channel') return;
  const rec = { id: String(entity.id), hash: String(entity.accessHash || '0'), title: entity.title };
  if (!indexChannel || indexChannel.id !== rec.id || indexChannel.hash !== rec.hash) {
    indexChannel = rec;
    writeJSON(CH_KEY, rec);
  }
}
export function setDialogsComplete(v) { dialogsComplete = !!v; }

async function ensureIndexChannel(client) {
  if (indexChannel) return indexChannel;
  try {
    const res = await withTimeout(client.invoke(new Api.contacts.Search({ q: INDEX_CHANNEL_TITLE, limit: 10 })), 5000);
    const found = (res.chats || []).find(c => c.title === INDEX_CHANNEL_TITLE && c.left !== true);
    if (found) { noteDialogEntity(found); return indexChannel; }
  } catch (_) {}
  // Solo se crea si la lista de canales se leyó entera: si no, podría existir y no haberse visto.
  if (!dialogsComplete) return null;
  try {
    const res = await client.invoke(new Api.channels.CreateChannel({
      title: INDEX_CHANNEL_TITLE,
      about: 'Índice compartido de la videoteca de TGVideo (no eliminar; se regenera solo)',
      broadcast: true,
      megagroup: false,
    }));
    const chat = res.chats?.[0];
    if (chat) noteDialogEntity(chat);
  } catch (err) {
    console.warn('[index] No se pudo crear el canal del índice', err);
  }
  return indexChannel;
}

/**
 * Canal de la videoteca listo para leer/escribir (lo usa también sync/externalIndex.js para
 * guardar ahí la copia de los canales externos). Devuelve null si aún no está disponible.
 */
export async function getIndexTarget() {
  if (!deps) return null;
  const client = await deps.getClient();
  if (!client) return null;
  const ch = await ensureIndexChannel(client);
  if (!ch) return null;
  return { client, peer: deps.peerOf(ch), kv: deps.kv, libKey: deps.libKey };
}
/** Cliente y peerOf (los usan las portadas de deportes para leer los canales propios de deportes). */
export function getIndexDeps() { return deps; }
export { gzip as gzipText, gunzip as gunzipBytes, floodSeconds, stableStringify, fnv8 };

function forgetIndexChannelIfInvalid(err) {
  if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHAT_ID_INVALID|PEER_ID_INVALID/i.test(String(err?.errorMessage || err?.message || ''))) {
    indexChannel = null;
    try { localStorage.removeItem(CH_KEY); } catch (_) {}
  }
}

/** Lista los índices publicados: Map idCanal → { top, hash, gz, msgId, media, dupes[] } */
export async function listRemote({ force = false } = {}) {
  if (!force && remoteCache && Date.now() - remoteCacheAt < 30000) return remoteCache;
  const map = new Map();
  if (!deps || !indexChannel) return map;
  const client = await deps.getClient();
  if (!client) return map;
  const peer = deps.peerOf(indexChannel);
  let offsetId = 0;
  try {
    for (let page = 0; page < 5; page++) {
      const msgs = await withTimeout(client.getMessages(peer, { limit: 100, offsetId }), 10000);
      if (!msgs?.length) break;
      for (const msg of msgs) {
        const doc = msg.media?.document;
        const name = doc?.attributes?.find(a => a.className === 'DocumentAttributeFilename')?.fileName;
        if (name && SPORTS_ART_RE.test(name)) {
          if (!lastSportsArt || msg.id > lastSportsArt.msgId) lastSportsArt = { msgId: msg.id, media: msg.media };
          continue;
        }
        const m = name && FILE_RE.exec(name);
        if (!m) continue;
        const rec = { chId: m[1], top: Number(m[2]), hash: m[3], gz: !!m[4], msgId: msg.id, media: msg.media, dupes: [] };
        const cur = map.get(rec.chId);
        if (!cur) { map.set(rec.chId, rec); continue; }
        const better = rec.top > cur.top || (rec.top === cur.top && rec.msgId > cur.msgId);
        if (better) { rec.dupes = [...cur.dupes, cur.msgId]; map.set(rec.chId, rec); } else cur.dupes.push(rec.msgId);
      }
      if (msgs.length < 100) break;
      offsetId = msgs[msgs.length - 1].id;
    }
  } catch (err) {
    forgetIndexChannelIfInvalid(err);
    throw err;
  }
  remoteCache = map;
  remoteCacheAt = Date.now();
  if (lastSportsArt) try { sportsArtListener?.(lastSportsArt); } catch (_) {}
  return map;
}

async function downloadShard(client, r) {
  try {
    const buf = await withTimeout(client.downloadMedia(r.media, {}), 20000);
    if (!buf) return null;
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const text = r.gz ? await gunzip(bytes) : new TextDecoder().decode(bytes);
    if (!text) return null;
    const p = JSON.parse(text);
    return (p && p.v === 1 && Array.isArray(p.files)) ? p : null;
  } catch (err) {
    console.warn('[index] No se pudo leer el índice del canal', r.chId, err?.message || err);
    return null;
  }
}

// ───────────────────────── antes de montar la biblioteca ─────────────────────────
/**
 * Trae lo que otros equipos ya han publicado y lo mete en el objeto local (library_v2).
 * Devuelve el objeto (nuevo si no había biblioteca local). Nunca lanza: si algo falla,
 * la biblioteca se monta como siempre, escaneando.
 */
export async function syncIndexBefore(previousObj, channels, { timeoutMs = 12000 } = {}) {
  const obj = previousObj || {};
  if (!deps || !indexChannel || !Array.isArray(channels) || !channels.length) return obj;
  const started = Date.now();
  try {
    const client = await deps.getClient();
    if (!client) return obj;
    const remote = await withTimeout(listRemote({ force: true }), timeoutMs);
    if (!remote.size) return obj;
    obj.cache = obj.cache || {};
    obj.metadataMap = obj.metadataMap || {};
    const synced = readJSON(STATE_KEY, {});
    const byId = new Map(channels.map(c => [String(c.id), c]));
    const todo = [];
    for (const [chId, r] of remote) {
      const ch = byId.get(chId);
      if (!ch) continue; // canal que este equipo no ve
      const entry = obj.cache[chId];
      if (entry?.files?.length && synced[chId] === r.hash) continue; // lo remoto no ha cambiado
      const localHash = entry?.files?.length ? payloadHash(channelPayload(chId, entry, obj.metadataMap)) : null;
      if (localHash === r.hash) { synced[chId] = r.hash; continue; }
      // Sin registro de sincronización no se sabe quién cambió: se une por fecha de edición en lugar de
      // tirar lo local (podía llevar un caption editado aquí que el índice remoto aún no tenía).
      todo.push({ ch, r, localChanged: !!localHash && localHash !== synced[chId] });
    }
    let adopted = 0;
    for (let i = 0; i < todo.length; i += 3) {
      if (Date.now() - started > timeoutMs) { console.warn('[index] Tiempo agotado; el resto se completa escaneando.'); break; }
      await Promise.all(todo.slice(i, i + 3).map(async (t) => {
        const p = await downloadShard(client, t.r);
        if (!p) return;
        mergeShard(obj, t.ch, p, t.localChanged);
        synced[String(t.ch.id)] = t.r.hash;
        adopted++;
      }));
    }
    writeJSON(STATE_KEY, synced);
    applyCaptionJournal(obj); // lo editado aquí y aún no publicado no se pierde al adoptar lo remoto
    if (adopted) console.info(`[index] ${adopted} canales tomados del índice compartido (${Date.now() - started} ms).`);
  } catch (err) {
    console.warn('[index] Índice compartido no disponible, se escanea como siempre:', err?.message || err);
  }
  return obj;
}

/** ¿Quedó una publicación del índice sin terminar (app cerrada, error de red…)? */
export function isPublishPending() {
  try { return !!localStorage.getItem(PUBLISH_PENDING_KEY); } catch (_) { return false; }
}

/**
 * Comprobación ligera para el arranque (library/startupDelta.js): con un solo listado del canal del
 * índice, sin descargar nada, dice si otro equipo publicó cambios de algún canal conocido y qué
 * canales publicados no conoce este equipo (posible canal nuevo).
 * Devuelve null si no se puede saber (sin canal del índice o error): quien llama hace lo de siempre.
 */
export async function indexDelta(knownIds) {
  if (!deps || !indexChannel) return { changed: [], unknown: [], available: false };
  const remote = await withTimeout(listRemote({ force: true }), 8000);
  const synced = readJSON(STATE_KEY, {});
  const changed = [];
  const unknown = [];
  for (const [chId, r] of remote) {
    if (!knownIds.has(chId)) unknown.push(chId);
    else if (synced[chId] !== r.hash) changed.push(chId);
  }
  return { changed, unknown, available: true };
}

/** Ids de canal con índice publicado (del último listado, sin pedir nada nuevo si es reciente). */
export async function remoteIndexIds() {
  if (!deps || !indexChannel) return [];
  try { return [...(await listRemote()).keys()]; } catch (_) { return []; }
}

// ───────────────────────── publicar ─────────────────────────
/** Publica (agrupado) los canales que han cambiado en este equipo. */
export function schedulePublish(delayMs = 20000, { authoritative = false } = {}) {
  // authoritative: la biblioteca se acaba de leer entera de Telegram («Actualizar biblioteca» completo),
  // así que lo local es la verdad y se publica aunque el índice remoto no se haya integrado.
  try {
    if (authoritative || localStorage.getItem(PUBLISH_PENDING_KEY) !== '2') localStorage.setItem(PUBLISH_PENDING_KEY, authoritative ? '2' : '1');
  } catch (_) {}
  clearTimeout(publishTimer);
  // v0.9.85: con un vídeo abierto se espera a que se cierre (se reintenta cada 30 s)
  timeoutWhenNotPlaying(() => { publishNow().catch(e => console.warn('[index] publicar falló', e)); }, delayMs, (id) => { publishTimer = id; });
}

async function uploadShard(client, peer, p, hash) {
  const json = JSON.stringify(p);
  const gz = await gzip(json).catch(() => null);
  const filename = `idx_${p.id}_${p.top}_${hash}.json${gz ? '.gz' : ''}`;
  const file = new File([gz || json], filename, { type: gz ? 'application/gzip' : 'application/json' });
  const uploaded = await client.uploadFile({ file, workers: 1 });
  const sent = await client.sendFile(peer, {
    file: uploaded,
    caption: `Índice ${p.title.replace(/::tgstorage$/i, '')} · ${p.files.length} vídeos`,
    forceDocument: true,
    attributes: [new Api.DocumentAttributeFilename({ fileName: filename })],
  });
  return sent?.id || 0;
}

export function publishNow() {
  if (publishing) return publishing;
  publishing = (async () => {
    if (!deps) return;
    const client = await deps.getClient();
    if (!client) return;
    const obj = await deps.kv.get(deps.libKey).catch(() => null);
    if (!obj?.cache) { try { localStorage.removeItem(PUBLISH_PENDING_KEY); } catch (_) {} return; }
    if (!(await ensureIndexChannel(client))) return;
    let authoritative = false;
    try { authoritative = localStorage.getItem(PUBLISH_PENDING_KEY) === '2'; } catch (_) {}
    if (applyCaptionJournal(obj)) await deps.kv.set(deps.libKey, obj).catch(() => {});
    const peer = deps.peerOf(indexChannel);
    const remote = await listRemote({ force: true });
    const synced = readJSON(STATE_KEY, {});
    let uploaded = 0;
    for (const [chId, entry] of Object.entries(obj.cache)) {
      if (!isIndexableEntry(chId, entry) || !entry.files.length) continue;
      await sleep(0); // no bloquear la interfaz con muchos canales
      const p = channelPayload(chId, entry, obj.metadataMap);
      const hash = payloadHash(p);
      const r = remote.get(chId);
      if (r && r.hash === hash) { synced[chId] = hash; confirmJournal(p); continue; }
      // Índice remoto que este equipo no ha integrado (otro equipo lo cambió, o aquí nunca se llegó a
      // sincronizar ese canal): primero se integra en el próximo arranque. Antes, sin registro de
      // sincronización y con el mismo último mensaje, se publicaba encima la copia local antigua y se
      // borraba la buena (así volvía un caption editado en otro equipo). Tras un escaneo completo sí
      // se publica: lo local acaba de leerse de Telegram.
      if (r && synced[chId] !== r.hash && !authoritative) continue;
      let attempt = 0;
      while (attempt < 2) {
        try {
          const newId = await uploadShard(client, peer, p, hash);
          synced[chId] = hash;
          confirmJournal(p);
          uploaded++;
          const old = [r?.msgId, ...(r?.dupes || [])].filter(id => id && id < newId);
          if (old.length) await client.deleteMessages(peer, old, { revoke: true }).catch(() => {});
          break;
        } catch (err) {
          const wait = floodSeconds(err);
          forgetIndexChannelIfInvalid(err);
          if (wait && wait <= 60 && attempt === 0) { await sleep(wait * 1000 + 500); attempt++; continue; }
          console.warn('[index] No se pudo publicar el índice del canal', entry.title, err?.message || err);
          writeJSON(STATE_KEY, synced);
          return; // se reintentará en la próxima publicación
        }
      }
      await sleep(UPLOAD_PAUSE_MS);
    }
    writeJSON(STATE_KEY, synced);
    remoteCache = null;
    try { localStorage.removeItem(PUBLISH_PENDING_KEY); } catch (_) {}
    if (uploaded) console.info(`[index] Publicados ${uploaded} índices de canal.`);
  })().finally(() => { publishing = null; });
  return publishing;
}

// ───────────────────────── ediciones de captions ─────────────────────────
/**
 * Avisar después de editar el caption de un mensaje desde la app. Actualiza la caché local de
 * ese archivo (el último mensaje del canal no cambia con una edición, así que el escaneo
 * incremental nunca la vería) y programa la publicación del índice de su canal.
 */
export function noteCaptionEdit(channelId, messageId, caption) {
  const chId = String(channelId || '');
  if (!chId || chId.startsWith('ext-') || !messageId) return;
  const ed = { chId, m: Number(messageId), c: String(caption || ''), e: Math.floor(Date.now() / 1000) };
  pendingEdits.set(`${chId}:${messageId}`, ed);
  const journal = readJSON(EDIT_JOURNAL_KEY, {});
  journal[`${chId}:${ed.m}`] = { ...ed, b: 0 };
  writeJSON(EDIT_JOURNAL_KEY, journal);
  clearTimeout(editTimer);
  editTimer = setTimeout(flushEdits, 3000);
}

async function flushEdits() {
  if (!deps || !pendingEdits.size) return;
  pendingEdits.clear(); // ya están en el diario; desde ahí se aplican
  const obj = await deps.kv.get(deps.libKey).catch(() => null);
  if (!obj?.cache) return;
  if (!applyCaptionJournal(obj)) return;
  await deps.kv.set(deps.libKey, obj).catch(() => {});
  schedulePublish(15000);
}

function applyEditToEntry(obj, ed) {
  const entry = obj?.cache?.[ed.chId];
  const idx = entry?.files?.findIndex(f => Number(f.messageId) === ed.m) ?? -1;
  if (idx < 0) return 'missing';
  const old = entry.files[idx];
  if (String(old.rawCaption || old.caption || '') === ed.c) return 'same';
  // Una edición posterior hecha en otro sitio (Telegram u otro equipo) manda sobre la de este diario.
  if ((Number(old.editDate) || 0) > ed.e) return 'superseded';
  const ch = old.channel || { id: ed.chId, title: entry.title };
  const rec = expandFile(ch, { ...compactFile(old), c: ed.c, e: ed.e });
  if (!rec.season && !rec.episode && rec.mediaType !== 'movie' && (old.season || old.episode)) {
    rec.season = old.season; rec.episode = old.episode;
  }
  entry.files[idx] = rec;
  patchSavedTitles(obj.titles, ed.chId, ed.m, rec);
  return 'applied';
}

/**
 * Vuelve a aplicar sobre `obj` (library_v2) los captions editados en este equipo que el índice
 * publicado aún no tiene. Devuelve cuántos archivos ha cambiado. Llamar antes de guardar la biblioteca.
 */
export function applyCaptionJournal(obj) {
  if (!obj?.cache) return 0;
  const journal = readJSON(EDIT_JOURNAL_KEY, {});
  const keys = Object.keys(journal);
  if (!keys.length) return 0;
  const now = Math.floor(Date.now() / 1000);
  let changed = 0;
  let dirty = false;
  for (const k of keys) {
    const ed = journal[k];
    if (!ed || now - (Number(ed.e) || 0) > EDIT_JOURNAL_MAX_AGE) { delete journal[k]; dirty = true; continue; }
    const res = applyEditToEntry(obj, ed);
    if (res === 'applied') changed++;
    else if (res === 'superseded') { delete journal[k]; dirty = true; }
  }
  if (dirty) writeJSON(EDIT_JOURNAL_KEY, journal);
  return changed;
}

/** ¿Hay captions editados que todavía no se han usado para montar las fichas (agrupación, sección)? */
export function captionEditsNeedRebuild() {
  return Object.values(readJSON(EDIT_JOURNAL_KEY, {})).some(ed => ed && !ed.b);
}

/** Tras montar las fichas: las ediciones anteriores a `sinceSec` ya están reflejadas en ellas. */
export function markCaptionEditsBuilt(sinceSec) {
  const journal = readJSON(EDIT_JOURNAL_KEY, {});
  let dirty = false;
  for (const ed of Object.values(journal)) if (ed && !ed.b && (Number(ed.e) || 0) <= sinceSec) { ed.b = 1; dirty = true; }
  if (dirty) writeJSON(EDIT_JOURNAL_KEY, journal);
}

/** El índice publicado de un canal ya lleva estos captions: se quitan del diario. */
function confirmJournal(p) {
  const journal = readJSON(EDIT_JOURNAL_KEY, {});
  let dirty = false;
  for (const f of (p?.files || [])) {
    const k = `${p.id}:${Number(f.m)}`;
    const ed = journal[k];
    if (ed && ed.b && String(f.c || '') === ed.c) { delete journal[k]; dirty = true; }
  }
  if (dirty) writeJSON(EDIT_JOURNAL_KEY, journal);
}

// Fichas guardadas para el arranque rápido: el vídeo editado lleva su caption nuevo (antes, tras
// reiniciar sin novedades, volvía a verse el nombre antiguo hasta una actualización completa).
const CAPTION_FIELDS = ['caption', 'rawCaption', 'captionFileName', 'label', 'section', 'episodeTitle', 'synopsis', 'captionSynopsis', 'part', 'editDate'];
function patchSavedTitles(titles, chId, messageId, rec) {
  if (!Array.isArray(titles)) return;
  for (const t of titles) {
    const files = t?.archivos;
    if (!Array.isArray(files)) continue;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (Number(f?.messageId) !== messageId) continue;
      if (String(f.channelId || f.channel?.id || t.channel?.id || '') !== chId) continue;
      const next = { ...f };
      for (const k of CAPTION_FIELDS) if (k in rec) next[k] = rec[k];
      files[i] = next;
    }
  }
}

/**
 * «Borrar identificación guardada»: vuelve a leer de Telegram los captions de esos mensajes, sin
 * escanear el canal. Primero integra el índice compartido de ese canal; después, cada caption que no
 * coincide con lo guardado entra como edición (diario → caché local → fichas → índice de todos los
 * equipos). Antes, borrar la identificación no tocaba los captions y había que forzar un escaneo completo.
 * Devuelve cuántos vídeos tenían guardado un caption distinto del de Telegram.
 */
export async function refreshCaptionsFromTelegram(channelId, messageIds = []) {
  const chId = String(channelId || '');
  const ids = [...new Set((messageIds || []).map(Number).filter(n => n > 0))];
  if (!deps || !chId || chId.startsWith('ext-') || !ids.length) return 0;
  const client = await deps.getClient();
  if (!client) return 0;
  let obj = await deps.kv.get(deps.libKey).catch(() => null);
  if (!obj?.cache?.[chId]) return 0;
  const ch = (obj.channels || []).find(c => String(c.id) === chId) || { id: chId, title: obj.cache[chId].title || '' };
  obj = await syncIndexBefore(obj, [ch], { timeoutMs: 8000 });
  await deps.kv.set(deps.libKey, obj).catch(() => {});
  const peer = deps.peerOf(ch);
  const files = obj.cache[chId]?.files || [];
  let changed = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const msgs = await withTimeout(client.getMessages(peer, { ids: ids.slice(i, i + 100) }), 15000);
    for (const m of (msgs || [])) {
      if (!m?.id || !m.media) continue;
      const f = files.find(x => Number(x.messageId) === Number(m.id));
      const cap = String(m.message || '');
      if (!f || String(f.rawCaption || f.caption || '') === cap) continue;
      noteCaptionEdit(chId, m.id, cap);
      changed++;
    }
  }
  schedulePublish(5000); // solo sube el índice de los canales que han cambiado
  return changed;
}
