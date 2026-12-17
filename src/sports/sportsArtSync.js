// src/sports/sportsArtSync.js
// Portadas de deportes ↔ Telegram.
//
// Dónde se guarda cada portada (nunca en canales externos):
//   - Foto en el canal propio «…::Deportes::tgstorage» del partido/competición, con un caption
//     «#TGVideoPortada …». La ven todas las cuentas que tienen acceso a ese canal.
//   - Foto + portadas_deportes_<ts>.json en el canal privado «Videoteca::TGVideo::tgstorage»:
//     todos los equipos y perfiles de esta cuenta la reciben al arrancar sin escanear nada.
// Coste en el arranque: ninguna petición nueva. El listado de la videoteca que ya se hace para el
// índice (libraryIndex.listRemote) avisa del JSON más reciente y solo se descarga si ha cambiado.
// Las fotos antiguas de un canal de deportes se buscan UNA vez por canal y equipo, 20 s después de
// que aparezca en pantalla (una sola búsqueda por hashtag); las nuevas llegan con el escaneo normal.
import { Api } from 'telegram';
import { getIndexTarget, getIndexDeps, setSportsArtFileListener, listRemote } from '../sync/libraryIndex.js';
import { optimizeImageTo800px, fetchPosterBlob } from '../metadata/posterCache.js';
import {
  getArtState, mergeArtItems, putArtEntry, getArtEntry, setRemoteMsgId, artUrlOf, rememberArtImage,
  setArtDownloader, setSportsChannelHook, noteSportsArtMessage,
} from './sportsArtStore.js';
import { ART_TAG, buildArtCaption, competitionKey, matchKey } from './sportsArtKeys.js';
import { whenStartupSettled, whenQuiet } from '../core/startupGate.js';
import { timeoutWhenNotPlaying } from '../core/playbackGate.js';

const JSON_RE = /^portadas_deportes_(\d+)\.json$/;
const SCANNED_KEY = 'tgvideo_sports_art_scanned_v1';
const MAX_UPLOAD_EDGE = 1000;
const VT_CLEANUP_KEY = 'tgvideo_sports_art_vt_cleanup_v1';

let latestRemote = null; // { msgId, media }
let pulling = null;
let publishing = null;
let publishTimer = null;

const indexDepsOf = () => getIndexDeps(); // { getClient, peerOf } (los mismos que usa el índice de la videoteca)
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
const docName = (msg) => msg?.media?.document?.attributes?.find(a => a.className === 'DocumentAttributeFilename')?.fileName || '';

// ───────────────────────── JSON de la videoteca ─────────────────────────
/** libraryIndex.listRemote() avisa de cada mensaje con nombre portadas_deportes_*.json. */
export function isSportsArtJson(msg) { return JSON_RE.test(docName(msg)); }

function onRemoteFile(rec) {
  if (!rec?.msgId) return;
  if (!latestRemote || rec.msgId > latestRemote.msgId) latestRemote = rec;
  if (rec.msgId !== getArtState().msgId) setTimeout(() => { pullRemote().catch(() => {}); }, 1500);
}
setSportsArtFileListener(onRemoteFile);

/** Descarga y fusiona el JSON de la videoteca si es distinto del último leído. */
export function pullRemote() {
  if (pulling) return pulling;
  pulling = (async () => {
    const rec = latestRemote;
    if (!rec || rec.msgId === getArtState().msgId) return false;
    const target = await getIndexTarget();
    if (!target) return false;
    const buf = await withTimeout(target.client.downloadMedia(rec.media, {}), 20000);
    const data = JSON.parse(new TextDecoder().decode(buf instanceof Uint8Array ? buf : new Uint8Array(buf)));
    if (data?.v === 1 && data.items) mergeArtItems(data.items);
    setRemoteMsgId(rec.msgId);
    return true;
  })().catch((e) => { console.warn('[sportsArt] No se pudo leer el JSON de portadas', e?.message || e); return false; })
    .finally(() => { pulling = null; });
  return pulling;
}

/** Publica (agrupado) el JSON en la videoteca, fusionando antes lo que haya allí. */
export function schedulePublish(delayMs = 1500) {
  clearTimeout(publishTimer);
  timeoutWhenNotPlaying(() => { publishNow().catch(e => console.warn('[sportsArt] publicar falló', e?.message || e)); }, delayMs, (id) => { publishTimer = id; });
}

async function publishNow() {
  if (publishing) return publishing;
  publishing = (async () => {
    const target = await getIndexTarget();
    if (!target) return;
    await listRemote({ force: true }).catch(() => null); // avisa de la última versión → onRemoteFile
    await pullRemote();
    const prevMsgId = latestRemote?.msgId || 0;
    const st = getArtState();
    const json = JSON.stringify({ v: 1, updated_at: Date.now(), items: st.items });
    const filename = `portadas_deportes_${Date.now()}.json`;
    const file = new File([json], filename, { type: 'application/json' });
    const uploaded = await target.client.uploadFile({ file, workers: 1 });
    const sent = await target.client.sendFile(target.peer, {
      file: uploaded,
      caption: `Portadas de deportes · ${Object.values(st.items).filter(e => !e.deleted).length}`,
      forceDocument: true,
      attributes: [new Api.DocumentAttributeFilename({ fileName: filename })],
    });
    if (sent?.id) {
      latestRemote = { msgId: sent.id, media: sent.media };
      setRemoteMsgId(sent.id);
      if (prevMsgId && prevMsgId !== sent.id) target.client.deleteMessages(target.peer, [prevMsgId], { revoke: true }).catch(() => {});
    }
  })().finally(() => { publishing = null; });
  return publishing;
}

// ───────────────────────── imágenes ─────────────────────────
/** Carga una imagen (Blob/File) y la reduce a JPEG de máx. 1000 px para subirla. */
async function toUploadJpeg(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('No es una imagen válida'));
      im.src = url;
    });
    const w0 = img.naturalWidth || img.width;
    const h0 = img.naturalHeight || img.height;
    if (!w0 || !h0) throw new Error('No es una imagen válida');
    const scale = Math.min(1, MAX_UPLOAD_EDGE / Math.max(w0, h0));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(w0 * scale));
    cv.height = Math.max(1, Math.round(h0 * scale));
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    const out = await new Promise(res => cv.toBlob(res, 'image/jpeg', 0.86));
    if (!out) throw new Error('No se pudo preparar la imagen');
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Descarga una URL externa con la misma ruta que las portadas de películas (posterCache.js):
 * fetch con CORS y, en el APK, CapacitorHttp si la web no lo permite.
 */
async function fetchImage(url) {
  try {
    const blob = await withTimeout(fetchPosterBlob(url), 20000);
    return blob?.size && /^image\//.test(blob.type || 'image/') ? blob : null;
  } catch (_) {
    return null;
  }
}

async function channelPeer(client, peerOf, ch) {
  if (!ch?.id) return null;
  if (ch.hash && ch.hash !== '0' && peerOf) return peerOf({ id: ch.id, hash: ch.hash });
  try { return await client.getInputEntity(ch.id); } catch (_) { return null; }
}

async function downloadPhoto(client, peer, msgId) {
  const [msg] = await withTimeout(client.getMessages(peer, { ids: [Number(msgId)] }), 15000);
  if (!msg?.media || msg.media.className !== 'MessageMediaPhoto') return null;
  const buf = await withTimeout(client.downloadMedia(msg.media, {}), 30000);
  if (!buf) return null;
  return new Blob([buf instanceof Uint8Array ? buf : new Uint8Array(buf)], { type: 'image/jpeg' });
}


/** Descarga la imagen de una entrada: videoteca → canal de deportes → enlace externo. */
async function downloadEntryImage(e) {
  await whenStartupSettled(); // con la Home abriéndose no se baja nada de Telegram (core/startupGate.js)
  let blob = null;
  if (e.vt) {
    const target = await getIndexTarget().catch(() => null);
    if (target) blob = await downloadPhoto(target.client, target.peer, e.vt).catch(() => null);
  }
  if (!blob && e.ch?.msg && indexDepsOf()) {
    const client = await indexDepsOf().getClient();
    const peer = client ? await channelPeer(client, indexDepsOf().peerOf, e.ch) : null;
    if (peer) blob = await downloadPhoto(client, peer, e.ch.msg).catch(() => null);
  }
  if (!blob && e.url) blob = await fetchImage(e.url);
  return blob ? optimizeImageTo800px(blob) : null;
}
setArtDownloader(downloadEntryImage);

// ───────────────────────── fotos antiguas de los canales de deportes ─────────────────────────
function readScanned() {
  try { return JSON.parse(localStorage.getItem(SCANNED_KEY) || '{}') || {}; } catch (_) { return {}; }
}
const scanQueue = [];
let scanTimer = null;

function queueChannelScan(ch) {
  if (!ch?.id || readScanned()[String(ch.id)]) return;
  if (scanQueue.some(c => String(c.id) === String(ch.id))) return;
  scanQueue.push(ch);
  if (!scanTimer) scanTimer = setTimeout(runScans, 20000);
}
setSportsChannelHook(queueChannelScan);

async function runScans() {
  scanTimer = null;
  if (!indexDepsOf()) return;
  await whenQuiet(); // búsqueda de fotos antiguas: solo con el mando quieto
  const client = await indexDepsOf().getClient();
  if (!client) return;
  while (scanQueue.length) {
    const ch = scanQueue.shift();
    try {
      const peer = await channelPeer(client, indexDepsOf().peerOf, ch);
      if (!peer) continue;
      const msgs = await withTimeout(client.getMessages(peer, { search: ART_TAG, filter: new Api.InputMessagesFilterPhotos(), limit: 100 }), 15000);
      for (const m of (msgs || [])) noteSportsArtMessage(ch, m);
      const s = readScanned(); s[String(ch.id)] = Date.now();
      try { localStorage.setItem(SCANNED_KEY, JSON.stringify(s)); } catch (_) {}
    } catch (e) {
      console.warn('[sportsArt] No se pudieron buscar portadas en', ch.title || ch.id, e?.message || e);
    }
    await sleep(1500);
  }
}

// ───────────────────────── guardar / quitar ─────────────────────────
/** Clave de una portada a partir de sus datos. */
export function artKeyOf(d) {
  return d.kind === 'match' ? matchKey(d) : competitionKey(d.sport, d.competition);
}

async function sendPhoto(client, peer, uploaded, caption) {
  const sent = await withTimeout(client.sendFile(peer, { file: uploaded, caption, forceDocument: false }), 60000);
  return sent?.id || 0;
}

/**
 * Guarda una portada para todos.
 * @param {object} d        { kind, sport, competition, date, home, away, eventName }
 * @param {object} opts     { blob?: File|Blob, url?: string, channel?: { id, hash, title } (canal propio de deportes) }
 * @returns {Promise<{ ok: boolean, shared: boolean, message: string }>}
 */
export async function saveSportsArt(d, { blob = null, url = '', channel = null } = {}) {
  const key = artKeyOf(d);
  if (!key) return { ok: false, shared: false, message: d.kind === 'match' ? 'Faltan la fecha y los equipos (o el evento) del partido.' : 'Falta la competición.' };
  if (!indexDepsOf()) return { ok: false, shared: false, message: 'Telegram aún no está listo.' };
  const client = await indexDepsOf().getClient();
  if (!client) return { ok: false, shared: false, message: 'Sin conexión con Telegram.' };

  let source = blob;
  if (!source && url) source = await fetchImage(url);
  if (!source && !url) return { ok: false, shared: false, message: 'Elige una imagen o escribe una URL.' };

  const prev = getArtEntry(key);
  const base = { key, kind: d.kind === 'match' ? 'match' : 'competition', sport: d.sport || '', competition: d.competition || '', date: d.date || '', home: d.home || '', away: d.away || '', eventName: d.eventName || '' };

  if (!source) {
    // La web de origen no deja descargar la imagen (CORS / http): solo se guarda el enlace
    putArtEntry({ ...base, url, ts: Date.now() });
    schedulePublish();
    return { ok: true, shared: false, message: 'Guardada como enlace: esa web no deja copiar la imagen, así que otras cuentas no la verán. Súbela como archivo para compartirla.' };
  }

  // La foto se guarda en el canal de deportes propio (la ven todas las cuentas con acceso). En la
  // videoteca ya no: ahí solo va el JSON. Única excepción: una imagen subida desde un archivo que no se
  // ha podido publicar en el canal de deportes (si no, se perdería). Con una URL basta el enlace.
  const peer = channel ? await channelPeer(client, indexDepsOf().peerOf, { id: String(channel.id), hash: String(channel.hash || channel.accessHash || '') }) : null;
  let ch = null;
  let vt = 0;
  let jpeg = null;
  let target = null;
  if (source && (peer || blob)) {
    jpeg = await toUploadJpeg(source);
    const caption = buildArtCaption(base);
    const uploaded = await client.uploadFile({ file: new File([jpeg], 'portada.jpg', { type: 'image/jpeg' }), workers: 1 });
    if (peer) {
      try {
        const msg = await sendPhoto(client, peer, uploaded, caption);
        if (msg) ch = { id: String(channel.id), hash: String(channel.hash || channel.accessHash || ''), msg };
      } catch (e) { console.warn('[sportsArt] No se pudo publicar la foto en el canal de deportes', e?.message || e); }
    }
    if (!ch && blob && !url) {
      target = await getIndexTarget().catch(() => null);
      if (target) {
        try { vt = await sendPhoto(target.client, target.peer, uploaded, caption); } catch (e) { console.warn('[sportsArt] No se pudo guardar la foto en la videoteca', e?.message || e); }
      }
    }
  }
  if (!ch && !vt && !url) return { ok: false, shared: false, message: 'No se pudo guardar la imagen en Telegram.' };

  const entry = putArtEntry({ ...base, ...(vt ? { vt } : {}), ...(ch ? { ch } : {}), ...(url ? { url } : {}), ts: Date.now() });
  if (jpeg && (ch || vt)) { try { rememberArtImage(artUrlOf(entry), await optimizeImageTo800px(jpeg)); } catch (_) {} }
  schedulePublish();
  deleteOldPhotos(client, prev, target || await getIndexTarget().catch(() => null));
  let message = 'Portada guardada en el canal de deportes.';
  if (!ch && vt) message = 'Portada guardada para tus equipos. No se pudo publicar en el canal de deportes (¿no eres administrador?).';
  else if (!ch) message = 'Portada guardada como enlace para tus equipos.';
  return { ok: true, shared: Boolean(ch), message };
}

/** Quita la portada (lápida en la videoteca y borra sus fotos de los canales propios). */
export async function removeSportsArt(d) {
  const key = artKeyOf(d);
  const prev = getArtEntry(key);
  if (!prev) return { ok: true, message: 'No tenía portada.' };
  putArtEntry({ key, kind: prev.kind, sport: prev.sport, competition: prev.competition, date: prev.date, home: prev.home, away: prev.away, eventName: prev.eventName, deleted: true, ts: Date.now() });
  schedulePublish();
  const client = indexDepsOf() ? await indexDepsOf().getClient() : null;
  if (client) deleteOldPhotos(client, prev, await getIndexTarget().catch(() => null));
  return { ok: true, message: 'Portada quitada.' };
}

async function deleteOldPhotos(client, prev, target) {
  if (!prev) return;
  try {
    if (prev.ch?.msg) {
      const peer = await channelPeer(client, indexDepsOf()?.peerOf, prev.ch);
      if (peer) await client.deleteMessages(peer, [Number(prev.ch.msg)], { revoke: true });
    }
  } catch (_) {}
  try {
    if (prev.vt && target) await target.client.deleteMessages(target.peer, [Number(prev.vt)], { revoke: true });
  } catch (_) {}
}

// ───────────────────────── limpieza de fotos antiguas en la videoteca ─────────────────────────
/**
 * Una vez por equipo: borra de «Videoteca::TGVideo::tgstorage» las fotos de portada que ya no hacen
 * falta (versiones anteriores guardaban cada portada también allí). Se conservan solo las que son la
 * única copia de una imagen (subida desde archivo sin canal de deportes) y las de la última hora (otro
 * equipo puede estar guardando una ahora mismo). Las entradas que apuntaban a esas fotos pasan a usar
 * la del canal de deportes o el enlace original.
 */
async function cleanupVideotecaPhotos() {
  try { if (localStorage.getItem(VT_CLEANUP_KEY)) return; } catch (_) { return; }
  const target = await getIndexTarget().catch(() => null);
  if (!target) return;
  await listRemote({ force: true }).catch(() => null);
  await pullRemote();
  if (latestRemote && getArtState().msgId !== latestRemote.msgId) return; // sin el JSON al día no se borra nada
  const keep = new Set();
  const moved = {};
  for (const e of Object.values(getArtState().items)) {
    if (!e?.vt) continue;
    if (!e.deleted && !e.ch?.msg && !e.url) { keep.add(Number(e.vt)); continue; }
    const { vt, ...rest } = e;
    moved[e.key] = { ...rest, ts: (Number(e.ts) || 0) + 1 }; // +1: los demás equipos no vuelven a añadir la foto
  }
  if (Object.keys(moved).length && mergeArtItems(moved)) schedulePublish(1000);
  const msgs = await withTimeout(target.client.getMessages(target.peer, { search: ART_TAG, filter: new Api.InputMessagesFilterPhotos(), limit: 200 }), 20000);
  const cutoff = Math.floor(Date.now() / 1000) - 3600;
  const old = (msgs || []).filter(m => m?.id && !keep.has(Number(m.id)) && (Number(m.date) || 0) < cutoff && String(m.message || '').includes(ART_TAG)).map(m => m.id);
  for (let i = 0; i < old.length; i += 100) await target.client.deleteMessages(target.peer, old.slice(i, i + 100), { revoke: true });
  if (old.length) console.info(`[sportsArt] ${old.length} fotos de portada borradas de la videoteca.`);
  try { localStorage.setItem(VT_CLEANUP_KEY, String(Date.now())); } catch (_) {}
}
setTimeout(() => { cleanupVideotecaPhotos().catch(e => console.warn('[sportsArt] Limpieza de la videoteca pendiente', e?.message || e)); }, 60000);
