// src/library/startupDelta.js
/**
 * Arranque por diferencias.
 *
 * Con la biblioteca ya guardada en el equipo, la comprobación del arranque antes hacía siempre lo mismo:
 * recorrer TODOS los diálogos de Telegram (activos y archivados), la búsqueda «tgstorage», leer la
 * biblioteca entera de IndexedDB, volver a montar todos los títulos, reescribirla entera y, 20 s después,
 * recalcular el hash de cada canal para publicar el índice. Aunque no hubiera nada nuevo. En un Fire TV
 * con poca memoria eso se nota mientras el usuario ya navega por la Home.
 *
 * Ahora, si hay biblioteca local y la última lectura completa de diálogos es reciente:
 *   1. Una sola petición (messages.getPeerDialogs, 100 canales por petición) trae el último mensaje y el
 *      nombre de los canales tgstorage ya conocidos.
 *   2. Un solo listado del canal «Videoteca::TGVideo::tgstorage» (sin descargar nada) dice si otro equipo
 *      publicó cambios o si existe un canal que este equipo aún no conoce.
 *   3. Resultado:
 *        · 'unchanged' → no se lee ni se reescribe la biblioteca: la Home sigue tal cual.
 *        · 'quick'     → solo cambió algún canal conocido: se pasa la lista con los «últimos mensajes»
 *                        al día y buildTitles lee ÚNICAMENTE los mensajes nuevos de esos canales.
 *        · 'full'      → la comprobación de siempre (canal nuevo, salido o renombrado fuera del formato,
 *                        error de Telegram, primera vez, o pasaron más de FULL_SCAN_MAX_AGE_MS).
 *
 * Es seguro: ante cualquier duda (error, canal que no responde, dato raro) devuelve 'full', que es
 * exactamente el comportamiento anterior. Solo LEE Telegram.
 */
import { Api } from 'telegram';
import { parseChannelTitle } from './channels.js';
import { normalizeChannelId } from './uploadRefresh.js';
import { indexDelta, remoteIndexIds } from '../sync/libraryIndex.js';

const FULL_SCAN_KEY = 'tgvideo_dialogs_full_scan_v1'; // { at, ignore: [ids de índices que este equipo no ve] }
export const FULL_SCAN_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const BATCH = 100;
const RPC_TIMEOUT_MS = 8000;

function readState() {
  try { return JSON.parse(localStorage.getItem(FULL_SCAN_KEY) || 'null') || {}; } catch (_) { return {}; }
}
function writeState(st) {
  try { localStorage.setItem(FULL_SCAN_KEY, JSON.stringify(st)); } catch (_) {}
}
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
function toBig(v) {
  try { return BigInt(String(v)); } catch (_) { return null; }
}

/** Canal conocido → InputPeer (canal con hash, o grupo básico sin hash). */
function inputPeer(ch) {
  const id = toBig(normalizeChannelId(ch.id));
  if (id == null) return null;
  const hash = String(ch.hash || ch.accessHash || '');
  if (hash && hash !== '0' && hash !== 'undefined' && hash !== 'null') {
    const h = toBig(hash);
    return h == null ? null : new Api.InputPeerChannel({ channelId: id, accessHash: h });
  }
  return new Api.InputPeerChat({ chatId: id });
}
function peerKey(peer) {
  if (!peer) return '';
  if (peer.channelId != null) return String(peer.channelId);
  if (peer.chatId != null) return String(peer.chatId);
  return '';
}

/**
 * Anotar una lectura completa de diálogos correcta (llamar tras loadLibrary sin errores).
 * Los índices publicados de canales que ni así aparecen (de otra cuenta o canal del que se salió)
 * se recuerdan para no forzar otra lectura completa en cada arranque por su culpa.
 */
export async function noteFullDialogScan(channels) {
  const have = new Set((channels || []).map(c => normalizeChannelId(c.id)));
  const ignore = (await remoteIndexIds()).filter(id => !have.has(id));
  writeState({ at: Date.now(), ignore });
}

/**
 * Decide qué hace falta leer en este arranque. Nunca lanza.
 * @returns {Promise<{mode:'unchanged'|'quick'|'full', channels?:Array, reason?:string, changed?:number}>}
 */
export async function detectLibraryDelta({ client, channels, extIds = new Set(), maxAgeMs = FULL_SCAN_MAX_AGE_MS }) {
  const full = (reason) => ({ mode: 'full', reason });
  try {
    const st = readState();
    if (!st.at || Date.now() - st.at > maxAgeMs) return full('lectura completa de diálogos caducada');
    if (!client) return full('sin cliente');

    const known = [];
    for (const c of channels || []) {
      const id = normalizeChannelId(c?.id);
      if (!id || extIds.has(id) || extIds.has(String(c.id)) || String(c.id).startsWith('ext-')) continue;
      if (!parseChannelTitle(c.title || '')) continue;
      known.push({ ...c, id });
    }
    if (!known.length) return full('sin canales conocidos');

    // 1. Último mensaje y nombre de los canales conocidos, en lotes de 100.
    const dialogs = new Map();
    const chats = new Map();
    for (let i = 0; i < known.length; i += BATCH) {
      const peers = known.slice(i, i + BATCH).map(inputPeer);
      if (peers.some(p => !p)) return full('canal sin identificador válido');
      const res = await withTimeout(client.invoke(new Api.messages.GetPeerDialogs({
        peers: peers.map(peer => new Api.InputDialogPeer({ peer })),
      })), RPC_TIMEOUT_MS);
      for (const d of res?.dialogs || []) dialogs.set(peerKey(d.peer), d);
      for (const c of res?.chats || []) chats.set(String(c.id), c);
    }

    // 2. ¿Otro equipo publicó cambios o un canal que aquí no se conoce?
    const knownIds = new Set(known.map(c => c.id));
    const idx = await indexDelta(knownIds).catch(() => null);
    if (!idx) return full('índice compartido no disponible');
    const ignore = new Set(st.ignore || []);
    if (idx.unknown.some(id => !ignore.has(id))) return full('canal nuevo publicado por otro equipo');

    // 3. Comparar con lo guardado.
    let changed = 0;
    const out = [];
    for (const ch of known) {
      const d = dialogs.get(ch.id);
      const chat = chats.get(ch.id);
      if (!d || !chat || chat.left === true || /Forbidden/.test(chat.className || '')) return full(`canal no disponible: ${ch.title}`);
      const title = chat.title || ch.title;
      if (!parseChannelTitle(title)) return full(`canal renombrado fuera del formato: ${title}`);
      const top = Number(d.topMessage) || 0;
      const prevTop = Number(ch.top) || 0;
      const next = { ...ch, title, hash: String(chat.accessHash ?? ch.hash ?? ''), top: Math.max(top, prevTop) };
      if (top > prevTop || title !== ch.title) changed++;
      out.push(next);
    }
    // Lo mismo que hace loadLibrary: categoría, grupo y nombre salen del título del canal.
    for (const c of out) {
      const info = parseChannelTitle(c.title);
      Object.assign(c, { name: info.name, group: info.group, category: info.category, macro: !!info.macro, isYearContainer: !!info.isYearContainer, isSaga: !!info.isSaga });
    }
    if (!changed && !idx.changed.length) return { mode: 'unchanged', channels: out };
    return { mode: 'quick', channels: out, changed: changed + idx.changed.length };
  } catch (err) {
    return full(`error: ${err?.errorMessage || err?.message || err}`);
  }
}
