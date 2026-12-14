// src/sports/sportsArtStore.js
// Portadas de deportes compartidas por todos los perfiles y equipos (estado local + consulta).
//
// Fuentes que se fusionan aquí (por clave, gana el cambio más reciente; las bajas son lápidas):
//   1. portadas_deportes_<ts>.json en el canal privado «Videoteca::TGVideo::tgstorage» (esta cuenta).
//   2. Fotos con «#TGVideoPortada» en los canales propios «…::Deportes::tgstorage» (así las ven
//      también otras cuentas de Telegram con acceso al canal).
// Nunca se escribe en canales externos: ni este módulo ni sportsArtSync.js tocan canales ajenos.
//
// Entrada: { key, kind: 'competition'|'match', sport, competition, date, home, away, eventName,
//            vt?: idMensajeFotoEnVideoteca, ch?: { id, hash, msg }, url?: https externo, ts, deleted? }
// En las fichas la imagen se usa como URL "tgart:<clave>@<ts>": posterCache.js la resuelve con la
// imagen guardada en este equipo o la descarga de Telegram la primera vez.
import { createKV } from '../core/kv.js';
import { competitionKey, normArt, titleCompetition, fileMatchKey, parseArtCaption } from './sportsArtKeys.js';

const LS_KEY = 'tgvideo_sports_art_v1';
const TOMBSTONE_TTL_MS = 180 * 24 * 3600 * 1000;
export const ART_EVENT = 'tgvideo:sports-art-changed';

let state = readState();
let compIndex = null; // competición normalizada → [claves] (para fichas sin deporte en el caption)
const registry = new Map(); // id de ficha → último objeto ficha visto (para refrescarlas al cambiar)
let channelHook = null;
const channelsSeen = new Set();
let notifyTimer = null;

function readState() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (s && typeof s === 'object' && s.items) return { v: 1, msgId: Number(s.msgId) || 0, items: s.items };
  } catch (_) {}
  return { v: 1, msgId: 0, items: {} };
}
function writeState() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (_) {}
}

export function getArtState() { return state; }
export function setRemoteMsgId(id) { state.msgId = Number(id) || 0; writeState(); }

/** Avisa (agrupado) de que han cambiado portadas: sportsArtRefresh.js redibuja las fichas afectadas. */
function notifyChanged() {
  compIndex = null;
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => {
    try { window.dispatchEvent(new CustomEvent(ART_EVENT)); } catch (_) {}
  }, 50);
}

function dropOldTombstones() {
  const now = Date.now();
  for (const [k, e] of Object.entries(state.items)) {
    if (e?.deleted && now - (Number(e.ts) || 0) > TOMBSTONE_TTL_MS) delete state.items[k];
  }
}

/** Fusiona un mapa de entradas (de la videoteca o de fotos del canal). Devuelve true si cambió algo. */
export function mergeArtItems(items = {}) {
  let changed = false;
  for (const [key, e] of Object.entries(items || {})) {
    if (!e || typeof e !== 'object') continue;
    const cur = state.items[key];
    const ts = Number(e.ts) || 0;
    if (cur && (Number(cur.ts) || 0) > ts) continue;
    if (cur && (Number(cur.ts) || 0) === ts) {
      // Mismo cambio visto por dos caminos: se completan las referencias que falten (vt / ch / url)
      const extra = {};
      for (const f of ['vt', 'ch', 'url']) if (!cur[f] && e[f]) extra[f] = e[f];
      if (!Object.keys(extra).length) continue;
      state.items[key] = { ...cur, ...extra };
    } else {
      state.items[key] = { ...e, key };
    }
    changed = true;
  }
  if (changed) { dropOldTombstones(); writeState(); notifyChanged(); }
  return changed;
}

/** Guarda una entrada nueva (o una lápida con deleted: true). */
export function putArtEntry(entry) {
  if (!entry?.key) return null;
  const e = { ...entry, ts: Number(entry.ts) || Date.now() };
  state.items[entry.key] = e;
  writeState();
  notifyChanged();
  return e;
}

/**
 * Lleva la portada de una clave a otra cuando cambian los datos de un partido o el nombre de la
 * competición («Datos del evento»): sin esto la imagen se quedaba en la clave antigua y la ficha
 * aparecía sin portada. Reutiliza las mismas fotos de Telegram (vt / ch) y la imagen ya guardada
 * en este equipo. Solo copia si la clave nueva aún no tiene imagen. Devuelve true si copió.
 */
export function carryArtEntry(oldKey, newKey, fields = {}) {
  if (!oldKey || !newKey || oldKey === newKey) return false;
  const from = state.items[oldKey];
  if (!hasImage(from) || hasImage(state.items[newKey])) return false;
  const oldUrl = artUrlOf(from);
  const { deleted, ...rest } = from;
  const e = putArtEntry({ ...rest, ...fields, key: newKey, ts: Date.now() });
  const newUrl = artUrlOf(e);
  if (oldUrl && newUrl && oldUrl !== newUrl) {
    if (imgMem.has(oldUrl)) rememberArtImage(newUrl, imgMem.get(oldUrl));
    else imgKV.get(oldUrl).then(v => { if (v?.dataUrl) rememberArtImage(newUrl, v.dataUrl); }).catch(() => {});
  }
  return true;
}

export function getArtEntry(key) {
  const e = key ? state.items[key] : null;
  return e && !e.deleted ? e : null;
}

const hasImage = (e) => Boolean(e && !e.deleted && (e.vt || e.ch?.msg || e.url));

/** URL que usan las fichas para la imagen de una entrada. */
export function artUrlOf(e) {
  if (!hasImage(e)) return '';
  if (!e.vt && !e.ch?.msg) return e.url; // solo enlace externo
  return `tgart:${encodeURIComponent(e.key)}@${Number(e.ts) || 0}`;
}

/** "tgart:<clave>@<ts>" → entrada (null si ya no existe o cambió). */
export function entryFromArtUrl(url) {
  const m = String(url || '').match(/^tgart:([^@]+)@(\d+)$/);
  if (!m) return null;
  const e = state.items[decodeURIComponent(m[1])];
  return hasImage(e) ? e : null;
}

function competitionLookup(sport, competition) {
  const exact = state.items[competitionKey(sport, competition)];
  if (exact) return exact.deleted ? null : exact;
  const anySport = state.items[competitionKey('', competition)];
  if (anySport) return anySport.deleted ? null : anySport;
  // Misma competición guardada con otro deporte (p. ej. ficha antigua sin «Deporte:» en el caption)
  if (!compIndex) {
    compIndex = new Map();
    for (const [k, e] of Object.entries(state.items)) {
      if (e?.kind !== 'competition') continue;
      const c = k.split('|').slice(2).join('|');
      if (!compIndex.has(c)) compIndex.set(c, []);
      compIndex.get(c).push(k);
    }
  }
  const keys = compIndex.get(normArt(competition)) || [];
  const alive = keys.map(k => state.items[k]).filter(hasImage);
  return alive.length === 1 ? alive[0] : null;
}

/** Entrada de la portada de la competición de una ficha deportiva (o null). */
export function competitionArtEntry(t) {
  if (t?.tipo !== 'deporte') return null;
  const { sport, competition } = titleCompetition(t);
  return competitionLookup(sport, competition);
}

/** URL de la imagen propia de un partido (vídeo de la ficha), o ''. */
export function matchArtUrl(f) {
  const key = fileMatchKey(f);
  return key ? artUrlOf(state.items[key]) : '';
}

/**
 * Capa compartida para imagePrefs.applyImagePrefs(): { poster } de la competición.
 * El perfil puede seguir poniendo su propia imagen encima desde ⚙ › «Solo este perfil».
 */
export function sharedArtFor(t) {
  if (t?.tipo !== 'deporte' || t.id == null) return null;
  if (t.isSportsMatch) {
    // Partido dentro de una competición (sportsMatches.js): su imagen propia o, si no, la de la competición
    for (const f of (t.archivos || [])) { const u = matchArtUrl(f); if (u) return { poster: u }; }
    const comp = artUrlOf(competitionArtEntry(t));
    return comp ? { poster: comp } : null;
  }
  registry.set(String(t.id), t);
  if (t.channel?.id && !t.channel.isExternal && !channelsSeen.has(String(t.channel.id))) {
    channelsSeen.add(String(t.channel.id));
    try { channelHook?.(t.channel); } catch (_) {}
  }
  const url = artUrlOf(competitionArtEntry(t));
  return url ? { poster: url } : null;
}

export function registeredSportsTitles() { return [...registry.values()]; }

/** sportsArtSync.js recibe aquí cada canal de deportes propio que aparece en pantalla. */
export function setSportsChannelHook(fn) {
  channelHook = typeof fn === 'function' ? fn : null;
}

/**
 * Escaneo de canales (titles.js): las fotos con «#TGVideoPortada» de un canal propio de deportes
 * se convierten en portadas. Muy barato: solo mira el caption de los mensajes ya descargados.
 */
export function noteSportsArtMessage(ch, msg) {
  if (!ch || ch.isExternal || ch.category !== 'Deportes' || !msg?.photo && msg?.media?.className !== 'MessageMediaPhoto') return false;
  const parsed = parseArtCaption(msg.message || '');
  if (!parsed) return false;
  const ts = (Number(msg.date) || 0) * 1000;
  const cur = state.items[parsed.key];
  if (cur && Number(cur.ch?.msg) === Number(msg.id)) return false;
  const { key, ...rest } = parsed;
  return mergeArtItems({ [key]: { ...rest, key, ch: { id: String(ch.id), hash: String(ch.hash || ch.accessHash || ''), msg: Number(msg.id) }, ts } });
}

// ───────────────────────── imágenes guardadas en este equipo ─────────────────────────
const imgKV = createKV('tgvideo_sports_art', 'images');
const imgMem = new Map();
let downloader = null;
const inFlight = new Map();

/** sportsArtSync.js registra aquí cómo descargar de Telegram la imagen de una entrada. */
export function setArtDownloader(fn) { downloader = typeof fn === 'function' ? fn : null; }

/** Guarda en este equipo la imagen (data URL ya reducida) de una URL tgart:. */
export function rememberArtImage(url, dataUrl) {
  if (!url || !dataUrl) return;
  imgMem.set(url, dataUrl);
  imgKV.set(url, { dataUrl, at: Date.now(), size: Math.round(dataUrl.length * 0.75) }).catch(() => {});
  try { window.dispatchEvent(new CustomEvent('tgvideo:art-image-saved')); } catch (_) {}
}

// ── Caché de imágenes de deportes dentro de la caché de portadas (Ajustes › Caché) ──
// posterCache.js las suma al uso, las borra con «Vaciar caché», quita las huérfanas al optimizar
// y las incluye en el límite de MB (LRU), igual que las portadas de películas y series.
const artSize = (v) => Number(v?.size) || Math.round(String(v?.dataUrl || '').length * 0.75);

/** [[url, { size, lastUsed }]] de las imágenes de deportes guardadas en este equipo. */
export async function artImageEntries() {
  const list = await imgKV.entries().catch(() => []);
  return list.map(([k, v]) => [k, { size: artSize(v), lastUsed: Number(v?.lastUsed || v?.at) || 0 }]);
}

export async function deleteArtImage(url) {
  imgMem.delete(url);
  await imgKV.del(url).catch(() => {});
}

export async function clearArtImages() {
  imgMem.clear();
  await imgKV.clear().catch(() => {});
}

/**
 * Borra las imágenes que ya no usa ninguna portada vigente (cambiadas o quitadas).
 * Las vigentes son las URL tgart: actuales de todas las entradas, más las que se pasen.
 */
export async function pruneArtImages(activeUrls = []) {
  const keep = new Set(activeUrls.filter(Boolean));
  for (const e of Object.values(state.items)) { const u = artUrlOf(e); if (u) keep.add(u); }
  let deleted = 0, freedBytes = 0;
  for (const [k, v] of await imgKV.entries().catch(() => [])) {
    if (keep.has(k)) continue;
    imgMem.delete(k);
    await imgKV.del(k).catch(() => {});
    deleted++;
    freedBytes += artSize(v);
  }
  return { deleted, freedBytes };
}

/** Imagen tgart: ya en memoria de este equipo ('' si no); no lee IndexedDB ni descarga. */
export function peekArtImage(url) { return (url && imgMem.get(url)) || ''; }

/**
 * Sube a memoria las imágenes tgart: guardadas en este equipo (IndexedDB), sin descargar nada.
 * Lo llama posterCache.prewarmPosterCache() al arrancar para que las portadas de deportes salgan
 * al momento, igual que las de películas y series.
 */
export async function warmArtImages(urls = []) {
  const todo = [...new Set(urls)].filter(u => typeof u === 'string' && u.startsWith('tgart:') && !imgMem.has(u));
  if (!todo.length) return 0;
  let n = 0;
  await Promise.all(todo.map(async (u) => {
    const saved = await imgKV.get(u).catch(() => null);
    if (saved?.dataUrl) { imgMem.set(u, saved.dataUrl); n++; }
  }));
  return n;
}

/** tgart: → data URL (memoria, IndexedDB o descarga de Telegram). null si no se puede. */
export async function resolveArtImage(url) {
  if (imgMem.has(url)) return imgMem.get(url);
  if (inFlight.has(url)) return inFlight.get(url);
  const p = (async () => {
    const saved = await imgKV.get(url).catch(() => null);
    if (saved?.dataUrl) { imgMem.set(url, saved.dataUrl); return saved.dataUrl; }
    const e = entryFromArtUrl(url);
    if (!e || !downloader) return null;
    const dataUrl = await downloader(e).catch(() => null);
    if (dataUrl) rememberArtImage(url, dataUrl);
    return dataUrl || null;
  })();
  inFlight.set(url, p);
  try { return await p; } finally { inFlight.delete(url); }
}
