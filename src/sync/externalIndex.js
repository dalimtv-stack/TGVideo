// src/sync/externalIndex.js
/**
 * Copia de cada CANAL EXTERNO guardada en el canal privado «Videoteca::TGVideo::tgstorage».
 *
 * - Los canales externos son ajenos: JAMÁS se escribe nada en ellos. Este módulo solo lee de
 *   ellos (a través del escaneo) y escribe únicamente en el canal de la videoteca del usuario.
 * - Un archivo por canal externo:  extidx_<idVirtual>_<últimoMensaje>_<hash8>.json.gz
 *   con los vídeos (datos en bruto), las identificaciones automáticas guardadas del canal y las
 *   correcciones locales (episodios, reubicaciones entre series y vídeos ocultos).
 *   Las identificaciones manuales de TMDB ya viajan aparte (metadata_overrides) y no se duplican.
 * - Al añadir el canal en otro dispositivo (o abrirlo sin datos locales) se adopta esta copia y
 *   solo se escanean los mensajes posteriores, en vez de recorrer el canal entero.
 * - Se publica sola unos segundos después de cada corrección o actualización del canal, y también
 *   a mano desde el menú del canal («Guardar en la videoteca»). Si Telegram pide esperar
 *   (FloodWait), se espera y se reintenta.
 */
import { Api } from 'telegram';
import { createKV } from '../core/kv.js';
import { getIndexTarget, gzipText, gunzipBytes, floodSeconds, stableStringify, fnv8 } from './libraryIndex.js';
import { compactExternalFile, buildExternalFileRecord } from '../library/externalFileRecord.js';
import { getChannelLocalCorrections, mergeChannelLocalCorrections } from '../ui/externalTitlesCache.js';
import { isGenreOnlyLine } from '../metadata/tmdb.js';

const kv = createKV();
const EXT_KEY = 'external_sources_v1';
const LIB_KEY = 'library_v2';
const STATE_KEY = 'tgvideo_ext_index_state_v1'; // idVirtual → { hash, msgId, at }
const FILE_RE = /^extidx_(.+)_(\d+)_([0-9a-f]{8})\.json(\.gz)?$/;
const AUTO_DELAY_MS = 45000;
const MAX_FLOOD_WAIT_S = 600;

const timers = new Map();
const running = new Map();
let listCache = null;
let listCacheAt = 0;
let initialized = false;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
function readState() {
  try { return JSON.parse(localStorage.getItem(STATE_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function writeState(st) {
  try { localStorage.setItem(STATE_KEY, JSON.stringify(st)); } catch (_) {}
}
const cleanId = (id) => String(id || '').replace(/^ext-/, '').trim();

function keyBelongs(key, id) {
  const k = String(key || '');
  return k === id || k === `ext-${id}` || k.startsWith(`${id}:`) || k.startsWith(`${id}#`) || k.startsWith(`ext-${id}:`) || k.startsWith(`ext-${id}#`);
}

async function getSource(id) {
  const list = (await kv.get(EXT_KEY).catch(() => [])) || [];
  return list.find(s => cleanId(s.id ?? s.channelId) === id) || null;
}

function channelInfo(src, id) {
  return {
    id,
    channelId: String(src?.channelId || id).split('_top_')[0],
    isTopic: Boolean(src?.isTopic),
    topicId: src?.topicId || null,
    title: src?.title || '',
    groupName: src?.groupName || '',
    category: src?.category || '',
  };
}

// ───────────────────────── contenido ─────────────────────────

/** Construye el JSON del canal a partir de lo guardado en este equipo. */
export async function buildExternalPayload(channelId) {
  const id = cleanId(channelId);
  if (!id) return null;
  const src = await getSource(id);
  const files = (await kv.get(`ext_files_${id}`).catch(() => null)) || [];
  if (!Array.isArray(files) || !files.length) return null;
  const lib = await kv.get(LIB_KEY).catch(() => null);
  const meta = {};
  for (const [k, v] of Object.entries(lib?.metadataMap || {})) {
    // Las identificaciones absurdas de versiones anteriores ("Drama", "Comedia"…) no se publican
    if (v && keyBelongs(k, id) && !isGenreOnlyLine(v.name || v.title || '')) meta[k] = v;
  }
  const { eo, sm, hidden, hiddenAt } = await getChannelLocalCorrections(id);
  const compact = files.map(compactExternalFile).filter(c => c.m > 0).sort((a, b) => b.m - a.m);
  const top = compact.reduce((m, c) => Math.max(m, c.m), 0);
  // hiddenAt (fecha de cada ocultar/mostrar) solo se incluye si existe: así las copias sin cambios
  // conservan su hash y no se vuelven a subir. `hidden` se mantiene para equipos con versiones anteriores.
  const extra = Object.keys(hiddenAt || {}).length ? { hiddenAt } : {};
  return { v: 1, kind: 'ext', id, channel: channelInfo(src, id), top, files: compact, meta, eo, sm, hidden, ...extra };
}

export function externalPayloadHash(p) {
  const { savedAt, ...rest } = p || {};
  return fnv8(stableStringify(rest));
}

// ───────────────────────── listar / leer ─────────────────────────

async function listRemoteExternal({ force = false } = {}) {
  if (!force && listCache && Date.now() - listCacheAt < 30000) return listCache;
  const target = await getIndexTarget();
  const map = new Map();
  if (!target) return map;
  let offsetId = 0;
  for (let page = 0; page < 5; page++) {
    const msgs = await withTimeout(target.client.getMessages(target.peer, { limit: 100, offsetId }), 10000);
    if (!msgs?.length) break;
    for (const msg of msgs) {
      const doc = msg.media?.document;
      const name = doc?.attributes?.find(a => a.className === 'DocumentAttributeFilename')?.fileName;
      const m = name && FILE_RE.exec(name);
      if (!m) continue;
      const rec = { id: m[1], top: Number(m[2]), hash: m[3], gz: !!m[4], msgId: msg.id, media: msg.media, dupes: [] };
      const cur = map.get(rec.id);
      if (!cur) { map.set(rec.id, rec); continue; }
      if (rec.msgId > cur.msgId) { rec.dupes = [...cur.dupes, cur.msgId]; map.set(rec.id, rec); } else cur.dupes.push(rec.msgId);
    }
    if (msgs.length < 100) break;
    offsetId = msgs[msgs.length - 1].id;
  }
  listCache = map;
  listCacheAt = Date.now();
  return map;
}

/** Busca y descarga la copia de un canal externo en la videoteca. null si no hay. */
export async function findExternalSnapshot(channelId) {
  const id = cleanId(channelId);
  try {
    const remote = await listRemoteExternal({ force: true });
    const r = remote.get(id);
    if (!r) return null;
    const target = await getIndexTarget();
    if (!target) return null;
    const buf = await withTimeout(target.client.downloadMedia(r.media, {}), 30000);
    if (!buf) return null;
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const text = r.gz ? await gunzipBytes(bytes) : new TextDecoder().decode(bytes);
    const p = text ? JSON.parse(text) : null;
    if (!p || p.v !== 1 || p.kind !== 'ext' || !Array.isArray(p.files)) return null;
    p._msgId = r.msgId;
    p._hash = r.hash;
    return p;
  } catch (err) {
    console.warn('[ext-index] No se pudo leer la copia del canal externo', id, err?.message || err);
    return null;
  }
}

/**
 * Adopta la copia: guarda los vídeos como ext_files_<id> y en library_v2, añade las
 * identificaciones automáticas que falten y las correcciones locales. Devuelve las fichas.
 */
export async function adoptExternalSnapshot(channelRecord, p) {
  const id = cleanId(channelRecord?.id || p?.id);
  if (!id || !p) return [];
  const files = p.files.map(c => buildExternalFileRecord(channelRecord, id, c)).sort((a, b) => b.messageId - a.messageId);
  await kv.set(`ext_files_${id}`, files).catch(() => {});
  const lib = (await kv.get(LIB_KEY).catch(() => null)) || {};
  lib.cache = lib.cache || {};
  lib.cache[id] = files;
  lib.metadataMap = lib.metadataMap || {};
  for (const [k, v] of Object.entries(p.meta || {})) {
    if (v && !lib.metadataMap[k] && !isGenreOnlyLine(v.name || v.title || '')) lib.metadataMap[k] = v;
  }
  await kv.set(LIB_KEY, lib).catch(() => {});
  await mergeChannelLocalCorrections({ eo: p.eo, sm: p.sm, hidden: p.hidden, hiddenAt: p.hiddenAt });
  const st = readState();
  st[id] = { hash: p._hash || externalPayloadHash(p), msgId: p._msgId || 0, at: Date.now() };
  writeState(st);
  console.info(`[ext-index] Canal externo ${id}: ${files.length} vídeos tomados de la videoteca.`);
  return files;
}

// ───────────────────── actualizar un canal ya presente ─────────────────────

const lastRemoteCheck = new Map(); // idVirtual → ms de la última comprobación en esta sesión
const REMOTE_CHECK_GAP_MS = 3 * 60 * 1000;

/**
 * Canal externo que YA está en este equipo: si en la videoteca hay un extidx_ con número de mensaje
 * más reciente que el último leído/subido aquí (y con otro contenido), se descarga y se FUSIONA:
 *  - vídeos: se añaden los que este equipo no tiene (lo escaneado por otro dispositivo); no se
 *    borra nada de lo local;
 *  - identificaciones automáticas: se añaden las que falten;
 *  - correcciones (episodios, reubicaciones entre series y ocultos): gana la más reciente. En los
 *    ocultos también cuenta «mostrar»: dejar de ocultar algo en un equipo se aplica en los demás.
 * Una consulta como mucho cada 3 min por canal; sin versión nueva no se descarga nada.
 * @returns {Promise<boolean>} true si ha cambiado algo (hay que reconstruir los títulos).
 */
export async function refreshExternalFromRemote(channelRecord, { force = false } = {}) {
  const id = cleanId(channelRecord?.id ?? channelRecord?.channelId);
  if (!id) return false;
  if (!force && Date.now() - (lastRemoteCheck.get(id) || 0) < REMOTE_CHECK_GAP_MS) return false;
  lastRemoteCheck.set(id, Date.now());
  if (running.has(id)) return false; // este equipo está subiendo su copia ahora mismo
  try {
    const remote = await listRemoteExternal();
    const r = remote.get(id);
    const st = readState();
    const mine = st[id] || {};
    if (!r || r.msgId <= (Number(mine.msgId) || 0) || r.hash === mine.hash) return false;
    const p = await findExternalSnapshot(id);
    if (!p || p._msgId !== r.msgId) return false;

    const local = (await kv.get(`ext_files_${id}`).catch(() => null)) || [];
    const have = new Set(local.map(f => Number(f.messageId)));
    const added = p.files
      .filter(c => c && c.m > 0 && !have.has(Number(c.m)))
      .map(c => buildExternalFileRecord(channelRecord, id, c));
    const files = [...local, ...added].sort((a, b) => b.messageId - a.messageId);

    const lib = (await kv.get(LIB_KEY).catch(() => null)) || {};
    lib.metadataMap = lib.metadataMap || {};
    let metaAdded = 0;
    for (const [k, v] of Object.entries(p.meta || {})) {
      if (v && !lib.metadataMap[k] && !isGenreOnlyLine(v.name || v.title || '')) { lib.metadataMap[k] = v; metaAdded++; }
    }
    if (added.length) {
      await kv.set(`ext_files_${id}`, files).catch(() => {});
      lib.cache = lib.cache || {};
      lib.cache[id] = files;
    }
    if (added.length || metaAdded) await kv.set(LIB_KEY, lib).catch(() => {});
    const before = JSON.stringify(await getChannelLocalCorrections(id));
    await mergeChannelLocalCorrections({ eo: p.eo, sm: p.sm, hidden: p.hidden, hiddenAt: p.hiddenAt });
    const corrChanged = before !== JSON.stringify(await getChannelLocalCorrections(id));

    st[id] = { hash: p._hash, msgId: p._msgId, at: Date.now() };
    writeState(st);
    const changed = Boolean(added.length || metaAdded || corrChanged);
    console.info(`[ext-index] Canal externo ${id}: copia más reciente de la videoteca (mensaje ${p._msgId}) → ` +
      (changed ? `${added.length} vídeos nuevos, ${metaAdded} identificaciones, correcciones ${corrChanged ? 'actualizadas' : 'sin cambios'}.` : 'sin cambios.'));
    return changed;
  } catch (err) {
    console.warn('[ext-index] No se pudo comprobar la copia del canal externo', id, err?.message || err);
    return false;
  }
}

// ───────────────────────── publicar ─────────────────────────

async function uploadPayload(target, p, hash) {
  const json = JSON.stringify({ ...p, savedAt: Date.now() });
  const gz = await gzipText(json).catch(() => null);
  const filename = `extidx_${p.id}_${p.top}_${hash}.json${gz ? '.gz' : ''}`;
  const file = new File([gz || json], filename, { type: gz ? 'application/gzip' : 'application/json' });
  const uploaded = await target.client.uploadFile({ file, workers: 1 });
  const label = p.channel?.groupName || p.channel?.title || p.id;
  const sent = await target.client.sendFile(target.peer, {
    file: uploaded,
    caption: `Canal externo ${label} · ${p.files.length} vídeos`,
    forceDocument: true,
    attributes: [new Api.DocumentAttributeFilename({ fileName: filename })],
  });
  return sent?.id || 0;
}

/**
 * Publica ya la copia de un canal externo en la videoteca.
 * @returns {Promise<{ok:boolean, skipped?:boolean, reason?:string, files?:number}>}
 */
export function publishExternalNow(channelId, { onStatus } = {}) {
  const id = cleanId(channelId);
  if (!id) return Promise.resolve({ ok: false, reason: 'sin canal' });
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (running.has(id)) return running.get(id);
  const task = (async () => {
    const p = await buildExternalPayload(id);
    if (!p) return { ok: false, reason: 'el canal no tiene vídeos guardados en este equipo' };
    const hash = externalPayloadHash(p);
    const st = readState();
    if (st[id]?.hash === hash) return { ok: true, skipped: true, files: p.files.length };
    const target = await getIndexTarget();
    if (!target) return { ok: false, reason: 'el canal de la videoteca no está disponible' };
    const remote = await listRemoteExternal({ force: true }).catch(() => new Map());
    const r = remote.get(id);
    if (r && r.hash === hash) {
      st[id] = { hash, msgId: r.msgId, at: Date.now() };
      writeState(st);
      return { ok: true, skipped: true, files: p.files.length };
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        onStatus?.('Guardando en la videoteca…');
        const newId = await uploadPayload(target, p, hash);
        const old = [r?.msgId, ...(r?.dupes || [])].filter(x => x && x < newId);
        if (old.length) await target.client.deleteMessages(target.peer, old, { revoke: true }).catch(() => {});
        st[id] = { hash, msgId: newId, at: Date.now() };
        writeState(st);
        listCache = null;
        console.info(`[ext-index] Copia del canal externo ${id} guardada en la videoteca (${p.files.length} vídeos).`);
        return { ok: true, files: p.files.length };
      } catch (err) {
        const wait = floodSeconds(err);
        if (wait && wait <= MAX_FLOOD_WAIT_S) {
          onStatus?.(`Telegram pide esperar ${wait} s; se reintentará solo…`);
          console.warn(`[ext-index] FloodWait ${wait}s guardando ${id}; esperando y reintentando.`);
          await sleep(wait * 1000 + 1000);
          continue;
        }
        console.warn('[ext-index] No se pudo guardar la copia del canal externo', id, err?.message || err);
        return { ok: false, reason: err?.errorMessage || err?.message || String(err) };
      }
    }
    return { ok: false, reason: 'demasiadas esperas de Telegram' };
  })().finally(() => running.delete(id));
  running.set(id, task);
  return task;
}

/** Programa la publicación (agrupa varias correcciones seguidas en una sola subida). */
export function schedulePublishExternal(channelId, delayMs = AUTO_DELAY_MS) {
  const id = cleanId(channelId);
  if (!id) return;
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(async () => {
    timers.delete(id);
    if (!(await getSource(id))) return; // solo canales externos dados de alta
    publishExternalNow(id).catch(e => console.warn('[ext-index] publicar falló', e));
  }, delayMs));
}

/** Escucha los avisos de cambios en canales externos (correcciones, ocultos, escaneos). */
export function initExternalIndex() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  window.addEventListener('tgvideo:ext-channel-changed', (e) => {
    const id = e?.detail?.channelId;
    if (id) schedulePublishExternal(id);
  });
}
