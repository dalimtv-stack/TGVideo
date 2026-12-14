// src/ui/externalTitlesCache.js
// Caché en memoria para títulos derivados de canales externos, gestión de archivos ocultos, overrides de episodios y reubicación manual de episodios entre series.
import { createKV } from "../core/kv.js";

const kv = createKV();
const EXT_HIDDEN_KEY = "ext_hidden_files_v1";
const EPISODE_OVERRIDES_KEY = "tgv_episode_overrides_v1";
const SERIES_MOVES_KEY = "tgv_series_moves_v1";

export const EXT_CHANNEL_TITLES_CACHE = new Map();
const episodeOverridesMap = new Map();
const seriesMovesMap = new Map();

/**
 * Avisa de que las correcciones locales de un canal externo han cambiado, para que su copia en
 * la videoteca (sync/externalIndex.js) se vuelva a guardar. Es un evento para no crear
 * dependencias circulares entre módulos.
 */
export function notifyExternalChannelChanged(channelId) {
  const id = String(channelId || "").replace(/^ext-/, "").split("#")[0].trim();
  if (!id || typeof window === "undefined") return;
  try { window.dispatchEvent(new CustomEvent("tgvideo:ext-channel-changed", { detail: { channelId: id } })); } catch (_) {}
}

function channelOfItem(item) {
  if (!item) return "";
  if (typeof item === "string") return item.split(":")[0];
  return String(item.channelId || item.channel?.id || (item.key ? String(item.key).split(":")[0] : "") || "");
}

export function clearExternalChannelCache(channelId) {
  if (channelId) {
    const s = String(channelId);
    const raw = s.replace(/^ext-/, "");
    EXT_CHANNEL_TITLES_CACHE.delete(s);
    EXT_CHANNEL_TITLES_CACHE.delete(raw);
    EXT_CHANNEL_TITLES_CACHE.delete(`ext-${raw}`);
    return;
  }
  EXT_CHANNEL_TITLES_CACHE.clear();
}

let hiddenKeysSet = null;

/*
 * Fecha de cada «ocultar / mostrar» de un vídeo externo: clave → [1 oculto | 0 visible, ms].
 * Antes solo se guardaba la lista de ocultos y al fusionar la copia de otro equipo los ocultos se
 * SUMABAN: si se dejaba de ocultar algo en un equipo, los demás lo volvían a ocultar (y lo
 * devolvían a la copia de la videoteca). Con la fecha gana la última acción, también «mostrar».
 * Solo se lee al ocultar/mostrar o al fusionar/publicar la copia del canal: no se toca al arrancar.
 */
const HIDDEN_STAMPS_KEY = "tg_ext_hidden_stamps_v1";
const HIDDEN_STAMP_TTL_MS = 120 * 24 * 3600 * 1000; // los «mostrar» se olvidan a los 120 días

function readHiddenStamps() {
  try { return JSON.parse(localStorage.getItem(HIDDEN_STAMPS_KEY) || "{}") || {}; } catch (_) { return {}; }
}

function writeHiddenStamps(stamps) {
  const now = Date.now();
  for (const [k, v] of Object.entries(stamps)) {
    if (!Array.isArray(v) || (!v[0] && now - (Number(v[1]) || 0) > HIDDEN_STAMP_TTL_MS)) delete stamps[k];
  }
  try { localStorage.setItem(HIDDEN_STAMPS_KEY, JSON.stringify(stamps)); } catch (_) {}
}

function stampHiddenKeys(keys, hidden) {
  if (!keys.length) return;
  const stamps = readHiddenStamps();
  const now = Date.now();
  for (const k of keys) if (k) stamps[k] = [hidden ? 1 : 0, now];
  writeHiddenStamps(stamps);
}

function fileKeyVariants(item) {
  const out = [];
  const k = normalizeFileKey(item);
  if (k) out.push(k);
  if (typeof item === "object" && item !== null) {
    const chId = String(item.channelId || item.channel?.id || "");
    const msgId = String(item.messageId || "");
    if (chId && msgId) {
      const rawCh = chId.replace(/^ext-/, "");
      out.push(`${chId}:${msgId}`, `${rawCh}:${msgId}`, `ext-${rawCh}:${msgId}`);
    }
  }
  return [...new Set(out)];
}

function normalizeFileKey(f) {
  if (!f) return "";
  if (typeof f === "string") return f.trim();
  const k = f.key || (f.channelId && f.messageId ? `${f.channelId}:${f.messageId}` : "");
  return String(k || "").trim();
}

/**
 * Carga de forma asíncrona las claves de archivos ocultos desde IndexedDB/localStorage.
 */
export async function getHiddenExternalKeys() {
  if (hiddenKeysSet) return hiddenKeysSet;
  try {
    const fromKv = (await kv.get(EXT_HIDDEN_KEY).catch(() => null)) || [];
    const fromLs = (() => {
      try {
        const raw = localStorage.getItem("tg_ext_hidden_keys_v1");
        return raw ? JSON.parse(raw) : [];
      } catch (_) { return []; }
    })();
    const merged = new Set([...(Array.isArray(fromKv) ? fromKv : []), ...(Array.isArray(fromLs) ? fromLs : [])]);
    hiddenKeysSet = merged;
  } catch (_) {
    hiddenKeysSet = new Set();
  }
  return hiddenKeysSet;
}

/**
 * Comprueba de forma síncrona si un archivo de un canal externo está marcado como oculto.
 */
export function isExternalFileHiddenSync(fileOrKey) {
  if (!hiddenKeysSet) {
    try {
      const raw = localStorage.getItem("tg_ext_hidden_keys_v1");
      if (raw) hiddenKeysSet = new Set(JSON.parse(raw));
    } catch (_) {}
  }
  if (!hiddenKeysSet || hiddenKeysSet.size === 0) return false;

  const k = normalizeFileKey(fileOrKey);
  if (k && hiddenKeysSet.has(k)) return true;

  if (typeof fileOrKey === "object" && fileOrKey !== null) {
    const chId = String(fileOrKey.channelId || fileOrKey.channel?.id || "");
    const msgId = String(fileOrKey.messageId || "");
    if (chId && msgId) {
      if (hiddenKeysSet.has(`${chId}:${msgId}`)) return true;
      const rawCh = chId.replace(/^ext-/, "");
      if (hiddenKeysSet.has(`${rawCh}:${msgId}`)) return true;
      if (hiddenKeysSet.has(`ext-${rawCh}:${msgId}`)) return true;
    }
  }
  return false;
}

/**
 * Marca uno o varios archivos externos como ocultos (gestionados).
 */
export async function hideExternalFiles(filesOrKeys) {
  const set = await getHiddenExternalKeys();
  const list = Array.isArray(filesOrKeys) ? filesOrKeys : [filesOrKeys];
  const touched = [];
  for (const item of list) {
    if (!item) continue;
    for (const k of fileKeyVariants(item)) { set.add(k); touched.push(k); }
  }
  if (touched.length) {
    stampHiddenKeys(touched, true);
    const arr = Array.from(set);
    await kv.set(EXT_HIDDEN_KEY, arr).catch(console.warn);
    try { localStorage.setItem("tg_ext_hidden_keys_v1", JSON.stringify(arr)); } catch (_) {}
    for (const ch of new Set(list.map(channelOfItem).filter(Boolean))) notifyExternalChannelChanged(ch);
  }
  return set;
}

/**
 * Desoculta uno o varios archivos externos.
 */
export async function unhideExternalFiles(filesOrKeys) {
  const set = await getHiddenExternalKeys();
  const list = Array.isArray(filesOrKeys) ? filesOrKeys : [filesOrKeys];
  const touched = [];
  for (const item of list) {
    if (!item) continue;
    for (const k of fileKeyVariants(item)) { set.delete(k); touched.push(k); }
  }
  if (touched.length) {
    // Se guarda también el «mostrar» con su fecha para que la copia de otro equipo no lo vuelva a ocultar
    stampHiddenKeys(touched, false);
    const arr = Array.from(set);
    await kv.set(EXT_HIDDEN_KEY, arr).catch(console.warn);
    try { localStorage.setItem("tg_ext_hidden_keys_v1", JSON.stringify(arr)); } catch (_) {}
    for (const ch of new Set(list.map(channelOfItem).filter(Boolean))) notifyExternalChannelChanged(ch);
  }
  return set;
}

/**
 * Obtiene la corrección manual (temporada, episodio, título opcional) para un archivo.
 */
export function getEpisodeOverride(fileOrKey) {
  if (!fileOrKey) return null;
  if (episodeOverridesMap.size === 0) {
    try {
      const raw = localStorage.getItem(EPISODE_OVERRIDES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        for (const [k, v] of Object.entries(parsed)) episodeOverridesMap.set(k, v);
      }
    } catch (_) {}
  }

  if (typeof fileOrKey === "string") {
    return episodeOverridesMap.get(fileOrKey) || null;
  }

  const f = fileOrKey;
  if (f.key && episodeOverridesMap.has(f.key)) return episodeOverridesMap.get(f.key);

  const chId = String(f.channelId || f.channel?.id || "").trim();
  const msgId = String(f.messageId || "").trim();
  if (chId && msgId) {
    const rawCh = chId.replace(/^ext-/, "");
    const cand = episodeOverridesMap.get(`${chId}:${msgId}`)
      || episodeOverridesMap.get(`${rawCh}:${msgId}`)
      || episodeOverridesMap.get(`ext-${rawCh}:${msgId}`);
    if (cand) return cand;
  }
  return null;
}

/**
 * Aplica los overrides manuales existentes a una lista de archivos.
 */
export function applyEpisodeOverrides(files) {
  if (!Array.isArray(files)) return;
  for (const f of files) {
    if (!f) continue;
    const ov = getEpisodeOverride(f);
    if (ov) {
      // Los valores del caption de Telegram son la fuente común entre dispositivos;
      // un override local antiguo no debe volver a deshacerlos.
      if (!f.captionEpisodeOverride && Number.isInteger(ov.season)) f.season = ov.season;
      if (!f.captionEpisodeOverride && Number.isInteger(ov.episode)) f.episode = ov.episode;
      f.episodeOverride = ov;
      if (ov.name) {
        f.metadata = { ...(f.metadata || {}), name: ov.name };
      }
    }
  }
}

/**
 * Guarda localmente la corrección de temporada/episodio de un archivo.
 * Persiste en localStorage, IndexedDB (kv), library_v2, ext_files_* y en memoria.
 */
/** Claves con las que se guarda la corrección de un episodio (mismas que saveEpisodeOverride). */
function episodeOverrideKeys(title, file) {
  const keys = new Set();
  if (file?.key) keys.add(String(file.key).trim());
  const chId = String(file?.channelId || file?.channel?.id || title?.channel?.id || title?.origen?.channelId || "").trim();
  const msgId = String(file?.messageId || "").trim();
  if (chId && msgId) {
    keys.add(`${chId}:${msgId}`);
    const rawCh = chId.replace(/^ext-/, "");
    if (rawCh) {
      keys.add(`${rawCh}:${msgId}`);
      keys.add(`ext-${rawCh}:${msgId}`);
    }
  }
  const titleId = String(title?.id || "").trim();
  if (titleId && msgId) {
    keys.add(`${titleId}:${msgId}`);
    const rawT = titleId.replace(/^ext-/, "");
    if (rawT) keys.add(`${rawT}:${msgId}`);
  }
  return keys;
}

/**
 * Guarda de una vez las correcciones de muchos episodios de canales PROPIOS (al guardar la
 * biblioteca). Solo escribe las que han cambiado y lo hace con UNA escritura en localStorage y UNA
 * en IndexedDB. No toca library_v2 (quien llama ya guarda ahí sus episodeOverrides).
 * Antes se llamaba a saveEpisodeOverride por cada episodio: cientos de lecturas/escrituras
 * síncronas de localStorage y cientos de copias de library_v2 a la vez, que dejaban colgada la
 * app en Fire TV mientras se actualizaba la biblioteca.
 * @param {Array<{title, file, season, episode, name}>} entries
 * @returns {Promise<number>} cuántas claves cambiaron
 */
export async function saveEpisodeOverridesBulk(entries = []) {
  if (!Array.isArray(entries) || !entries.length) return 0;
  getEpisodeOverride("__init__"); // carga el mapa desde localStorage si aún no se había leído
  const changed = {};
  let count = 0;
  for (const { title, file, season, episode, name = null } of entries) {
    const s = Number(season);
    const ep = Number(episode);
    const nm = name ? String(name).trim() : null;
    for (const k of episodeOverrideKeys(title, file)) {
      const prev = episodeOverridesMap.get(k);
      if (prev && Number(prev.season) === s && Number(prev.episode) === ep && (prev.name || null) === nm) continue;
      const data = { season: s, episode: ep, name: nm, updated_at: Date.now() };
      episodeOverridesMap.set(k, data);
      changed[k] = data;
      count++;
    }
  }
  if (!count) return 0;
  try {
    const raw = localStorage.getItem(EPISODE_OVERRIDES_KEY);
    const stored = raw ? JSON.parse(raw) : {};
    Object.assign(stored, changed);
    localStorage.setItem(EPISODE_OVERRIDES_KEY, JSON.stringify(stored));
  } catch (_) {}
  try {
    const kvStored = (await kv.get(EPISODE_OVERRIDES_KEY).catch(() => ({}))) || {};
    Object.assign(kvStored, changed);
    await kv.set(EPISODE_OVERRIDES_KEY, kvStored).catch(() => {});
  } catch (_) {}
  return count;
}

export async function saveEpisodeOverride({ title, file, season, episode, name = null }) {
  const s = Number(season);
  const ep = Number(episode);
  const overrideData = {
    season: s,
    episode: ep,
    name: name ? String(name).trim() : null,
    updated_at: Date.now(),
  };

  const keys = new Set();
  if (file?.key) keys.add(String(file.key).trim());

  const chId = String(file?.channelId || file?.channel?.id || title?.channel?.id || title?.origen?.channelId || "").trim();
  const msgId = String(file?.messageId || "").trim();
  if (chId && msgId) {
    keys.add(`${chId}:${msgId}`);
    const rawCh = chId.replace(/^ext-/, "");
    if (rawCh) {
      keys.add(`${rawCh}:${msgId}`);
      keys.add(`ext-${rawCh}:${msgId}`);
    }
  }
  const titleId = String(title?.id || "").trim();
  if (titleId && msgId) {
    keys.add(`${titleId}:${msgId}`);
    const rawT = titleId.replace(/^ext-/, "");
    if (rawT) keys.add(`${rawT}:${msgId}`);
  }

  for (const k of keys) {
    episodeOverridesMap.set(k, overrideData);
  }

  try {
    const raw = localStorage.getItem(EPISODE_OVERRIDES_KEY);
    const stored = raw ? JSON.parse(raw) : {};
    for (const k of keys) stored[k] = overrideData;
    localStorage.setItem(EPISODE_OVERRIDES_KEY, JSON.stringify(stored));
  } catch (_) {}

  try {
    const kvStored = (await kv.get(EPISODE_OVERRIDES_KEY).catch(() => ({}))) || {};
    for (const k of keys) kvStored[k] = overrideData;
    await kv.set(EPISODE_OVERRIDES_KEY, kvStored).catch(() => {});
  } catch (_) {}

  try {
    const lib = await kv.get("library_v2").catch(() => null);
    if (lib) {
      lib.episodeOverrides = lib.episodeOverrides || {};
      for (const k of keys) lib.episodeOverrides[k] = { season: s, episode: ep, name: overrideData.name };
      await kv.set("library_v2", lib).catch(() => {});
    }
  } catch (_) {}

  const channelCandidates = [chId, chId.replace(/^ext-/, ""), `ext-${chId.replace(/^ext-/, "")}`].filter(Boolean);
  for (const cId of channelCandidates) {
    try {
      const extFiles = await kv.get(`ext_files_${cId}`).catch(() => null);
      if (Array.isArray(extFiles) && extFiles.length > 0) {
        let touched = false;
        for (const ef of extFiles) {
          if (String(ef.messageId) === msgId || ef.key === file?.key || keys.has(ef.key)) {
            ef.season = s;
            ef.episode = ep;
            ef.episodeOverride = overrideData;
            touched = true;
          }
        }
        if (touched) await kv.set(`ext_files_${cId}`, extFiles).catch(() => {});
      }
    } catch (_) {}
  }

  for (const cId of channelCandidates) {
    const cachedTitles = EXT_CHANNEL_TITLES_CACHE.get(cId);
    if (Array.isArray(cachedTitles)) {
      for (const ct of cachedTitles) {
        if (Array.isArray(ct.archivos)) {
          for (const cf of ct.archivos) {
            if (String(cf.messageId) === msgId || cf.key === file?.key || keys.has(cf.key)) {
              cf.season = s;
              cf.episode = ep;
              cf.episodeOverride = overrideData;
            }
          }
        }
      }
    }
  }

  notifyExternalChannelChanged(chId);

  if (file) {
    file.season = s;
    file.episode = ep;
    file.episodeOverride = overrideData;
    if (overrideData.name) {
      file.metadata = { ...(file.metadata || {}), name: overrideData.name };
    }
  }
}

/**
 * Carga de forma asíncrona todas las reubicaciones de series guardadas (IndexedDB y localStorage).
 */
export async function loadSeriesMovesAsync() {
  try {
    const rawLs = localStorage.getItem(SERIES_MOVES_KEY);
    if (rawLs) {
      const parsed = JSON.parse(rawLs);
      for (const [k, v] of Object.entries(parsed)) seriesMovesMap.set(k, v);
    }
  } catch (_) {}

  try {
    const fromKv = (await kv.get(SERIES_MOVES_KEY).catch(() => null)) || {};
    if (fromKv && typeof fromKv === "object") {
      for (const [k, v] of Object.entries(fromKv)) seriesMovesMap.set(k, v);
    }
  } catch (_) {}

  try {
    const lib = await kv.get("library_v2").catch(() => null);
    if (lib?.seriesMoves && typeof lib.seriesMoves === "object") {
      for (const [k, v] of Object.entries(lib.seriesMoves)) seriesMovesMap.set(k, v);
    }
  } catch (_) {}

  return seriesMovesMap;
}

/**
 * Obtiene la asignación manual de serie para un episodio (reubicación).
 */
export function getEpisodeSeriesMove(fileOrKey) {
  if (!fileOrKey) return null;
  if (seriesMovesMap.size === 0) {
    try {
      const raw = localStorage.getItem(SERIES_MOVES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        for (const [k, v] of Object.entries(parsed)) seriesMovesMap.set(k, v);
      }
    } catch (_) {}
  }

  if (typeof fileOrKey === "string") {
    return seriesMovesMap.get(fileOrKey) || null;
  }

  const f = fileOrKey;
  if (f.seriesMove) return f.seriesMove;
  if (f.key && seriesMovesMap.has(f.key)) return seriesMovesMap.get(f.key);

  const chId = String(f.channelId || f.channel?.id || "").trim();
  const msgId = String(f.messageId || "").trim();
  if (chId && msgId) {
    const rawCh = chId.replace(/^ext-/, "");
    const cand = seriesMovesMap.get(`${chId}:${msgId}`)
      || seriesMovesMap.get(`${rawCh}:${msgId}`)
      || seriesMovesMap.get(`ext-${rawCh}:${msgId}`);
    if (cand) return cand;
  }
  // Antes también se buscaba por nombre de archivo a secas. Eso hacía que un episodio llamado
  // igual en OTRA serie u otro canal (p. ej. «Capítulo 1.avi») se arrastrara a la serie destino
  // de una reubicación: era una de las causas de series distintas fusionadas. Ahora solo cuenta
  // el mensaje concreto (canal + id de mensaje).
  return null;
}

/**
 * Guarda la reubicación manual de un episodio a otra serie existente o nueva.
 * Persiste de inmediato en memoria, localStorage, IndexedDB (kv y library_v2),
 * y en los registros de archivos del canal externo (ext_files_*).
 */
export async function saveEpisodeSeriesMove({ file, sourceTitle, targetTitle, targetSeriesId, targetSeriesName, season, episode }) {
  const s = Number(season) || 1;
  const ep = Number(episode) || 1;
  const targetId = String(targetSeriesId || targetTitle?.id || "").trim();
  const targetName = String(targetSeriesName || targetTitle?.nombre || "").trim();

  const moveData = {
    targetTitleId: targetId,
    targetTitleName: targetName,
    sourceTitleId: sourceTitle ? String(sourceTitle.id || "") : null,
    sourceTitleName: sourceTitle ? String(sourceTitle.nombre || "") : null,
    season: s,
    episode: ep,
    updated_at: Date.now(),
  };

  const keys = new Set();
  if (file?.key) keys.add(String(file.key).trim());

  const chId = String(file?.channelId || file?.channel?.id || sourceTitle?.channel?.id || "").trim();
  const msgId = String(file?.messageId || "").trim();
  if (chId && msgId) {
    keys.add(`${chId}:${msgId}`);
    const rawCh = chId.replace(/^ext-/, "");
    if (rawCh) {
      keys.add(`${rawCh}:${msgId}`);
      keys.add(`ext-${rawCh}:${msgId}`);
    }
  }
  for (const k of keys) {
    seriesMovesMap.set(k, moveData);
  }

  try {
    const raw = localStorage.getItem(SERIES_MOVES_KEY);
    const stored = raw ? JSON.parse(raw) : {};
    for (const k of keys) stored[k] = moveData;
    localStorage.setItem(SERIES_MOVES_KEY, JSON.stringify(stored));
  } catch (_) {}

  try {
    const kvStored = (await kv.get(SERIES_MOVES_KEY).catch(() => ({}))) || {};
    for (const k of keys) kvStored[k] = moveData;
    await kv.set(SERIES_MOVES_KEY, kvStored).catch(() => {});
  } catch (_) {}

  try {
    const lib = await kv.get("library_v2").catch(() => null);
    if (lib) {
      lib.seriesMoves = lib.seriesMoves || {};
      for (const k of keys) lib.seriesMoves[k] = moveData;
      await kv.set("library_v2", lib).catch(() => {});
    }
  } catch (_) {}

  // Actualizar también en ext_files_* para que cualquier recarga futura preserve la asignación
  const channelCandidates = [chId, chId.replace(/^ext-/, ""), `ext-${chId.replace(/^ext-/, "")}`].filter(Boolean);
  for (const cId of channelCandidates) {
    try {
      const extFiles = await kv.get(`ext_files_${cId}`).catch(() => null);
      if (Array.isArray(extFiles) && extFiles.length > 0) {
        let touched = false;
        for (const ef of extFiles) {
          const match = (msgId && String(ef.messageId) === msgId) || (ef.key && keys.has(ef.key));
          if (match) {
            ef.season = s;
            ef.episode = ep;
            ef.seriesMove = moveData;
            ef.targetSeriesName = targetName;
            ef.targetSeriesId = targetId;
            touched = true;
          }
        }
        if (touched) await kv.set(`ext_files_${cId}`, extFiles).catch(() => {});
      }
    } catch (_) {}
  }

  // Mantener coherente también el override numérico
  await saveEpisodeOverride({ title: targetTitle || sourceTitle, file, season: s, episode: ep });

  if (file) {
    file.season = s;
    file.episode = ep;
    file.seriesMove = moveData;
    file.targetSeriesName = targetName;
    file.targetSeriesId = targetId;
  }
  notifyExternalChannelChanged(chId);
  return moveData;
}

/**
 * Filtra y consolida los episodios de una serie respetando las reubicaciones manuales:
 * - Excluye episodios que hayan sido movidos a otra serie.
 * - Incorpora episodios que hayan sido movidos hacia esta serie desde otras del mismo canal o contexto.
 */
export function filterSeriesFilesByMoves(title, channelPool = []) {
  if (!title || !Array.isArray(title.archivos)) return title?.archivos || [];
  if (seriesMovesMap.size === 0) {
    try {
      const raw = localStorage.getItem(SERIES_MOVES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        for (const [k, v] of Object.entries(parsed)) seriesMovesMap.set(k, v);
      }
    } catch (_) {}
  }

  const tId = String(title.id || "").trim();
  const tName = String(title.nombre || title.metadata?.name || title.metadata?.title || "").toLowerCase().trim();

  const isMatchingThisTitle = (move) => {
    if (!move) return false;
    if (move.targetTitleId && String(move.targetTitleId).trim() === tId) return true;
    if (move.targetTitleName && move.targetTitleName.toLowerCase().trim() === tName) return true;
    return false;
  };

  const isMovedAwayFromThis = (move) => {
    if (!move || (!move.targetTitleId && !move.targetTitleName)) return false;
    return !isMatchingThisTitle(move);
  };

  // 1. Descartar cualquier archivo que haya sido reubicado a otra serie
  let files = title.archivos.filter(f => {
    const move = getEpisodeSeriesMove(f);
    return !isMovedAwayFromThis(move);
  });

  // 2. Incorporar archivos de channelPool que hayan sido reubicados hacia esta serie
  if (Array.isArray(channelPool) && channelPool.length > 0) {
    const fileKeys = new Set();
    const fileId = (f) => f.key ? String(f.key) : `${f.channelId || f.channel?.id || ""}:${f.messageId}`;
    const addFileKey = (f) => { fileKeys.add(fileId(f)); };
    files.forEach(addFileKey);

    for (const otherTitle of channelPool) {
      if (otherTitle === title || !Array.isArray(otherTitle.archivos)) continue;
      for (const of of otherTitle.archivos) {
        const move = getEpisodeSeriesMove(of);
        if (isMatchingThisTitle(move)) {
          const hasKey = fileKeys.has(fileId(of));
          if (!hasKey) {
            if (Number.isInteger(move.season)) of.season = move.season;
            if (Number.isInteger(move.episode)) of.episode = move.episode;
            of.seriesMove = move;
            files.push(of);
            addFileKey(of);
          }
        }
      }
    }
  }

  // 3. Aplicar overrides numéricos y ordenar
  applyEpisodeOverrides(files);
  files.sort((a, b) =>
    ((Number(a.season) || 1) - (Number(b.season) || 1)) ||
    ((Number(a.episode) || 1) - (Number(b.episode) || 1)) ||
    ((Number(b.size) || 0) - (Number(a.size) || 0)) ||
    (a.date - b.date)
  );

  title.archivos = files;
  return files;
}

/**
 * Aplica las reubicaciones de series a una lista de títulos en memoria.
 */
export function applySeriesMoves(titles) {
  if (!Array.isArray(titles)) return titles;
  if (seriesMovesMap.size === 0) {
    try {
      const raw = localStorage.getItem(SERIES_MOVES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        for (const [k, v] of Object.entries(parsed)) seriesMovesMap.set(k, v);
      }
    } catch (_) {}
  }
  if (seriesMovesMap.size === 0) return titles;

  for (const t of titles) {
    if (!Array.isArray(t.archivos)) continue;
    const toRemove = [];
    for (const f of t.archivos) {
      const move = getEpisodeSeriesMove(f);
      if (move && (move.targetTitleId || move.targetTitleName)) {
        const isCurrentTarget = String(move.targetTitleId) === String(t.id) ||
          (t.tipo === "serie" && t.nombre && move.targetTitleName && t.nombre.toLowerCase().trim() === move.targetTitleName.toLowerCase().trim());
        if (isCurrentTarget) continue;

        toRemove.push(f);
        let target = titles.find(x => String(x.id) === String(move.targetTitleId) || (x.tipo === "serie" && x.nombre && move.targetTitleName && x.nombre.toLowerCase().trim() === move.targetTitleName.toLowerCase().trim()));
        if (!target) {
          target = {
            id: move.targetTitleId || `ext#${move.targetTitleName}`,
            tipo: "serie",
            nombre: move.targetTitleName || "Serie",
            grupo: t.grupo || "Series",
            channel: t.channel,
            origen: t.origen,
            archivos: [],
            ultimoMensajeFecha: f.date || 0,
          };
          titles.push(target);
        }
        if (Number.isInteger(move.season)) f.season = move.season;
        if (Number.isInteger(move.episode)) f.episode = move.episode;
        f.seriesMove = move;
        const alreadyInTarget = target.archivos.some(existing => existing === f || existing.key === f.key || (f.messageId && String(existing.messageId) === String(f.messageId)));
        if (!alreadyInTarget) {
          target.archivos.push(f);
          target.archivos.sort((a, b) => ((Number(a.season) || 1) - (Number(b.season) || 1)) || ((Number(a.episode) || 1) - (Number(b.episode) || 1)) || (a.date - b.date));
        }
      }
    }
    if (toRemove.length > 0) {
      t.archivos = t.archivos.filter(f => !toRemove.some(r => r === f || (r.key && r.key === f.key) || (r.messageId && String(r.messageId) === String(f.messageId))));
    }
  }

  return titles.filter(t => Array.isArray(t.archivos) && t.archivos.length > 0);
}

// ───────────── correcciones locales de un canal (para su copia en la videoteca) ─────────────

function keyBelongsToChannel(key, channelId) {
  const k = String(key || "");
  const id = String(channelId || "").replace(/^ext-/, "");
  if (!id) return false;
  return k.startsWith(`${id}:`) || k.startsWith(`${id}#`) || k.startsWith(`ext-${id}:`) || k.startsWith(`ext-${id}#`);
}

function readStore(key) {
  let out = {};
  try { const raw = localStorage.getItem(key); if (raw) out = { ...JSON.parse(raw) }; } catch (_) {}
  return out;
}

/**
 * Correcciones locales (episodios, reubicaciones y ocultos) de UN canal externo.
 * Las identificaciones TMDB no van aquí: ya se sincronizan aparte (metadata_overrides).
 */
export async function getChannelLocalCorrections(channelId) {
  const eoAll = { ...readStore(EPISODE_OVERRIDES_KEY), ...((await kv.get(EPISODE_OVERRIDES_KEY).catch(() => null)) || {}) };
  const smAll = { ...readStore(SERIES_MOVES_KEY), ...((await kv.get(SERIES_MOVES_KEY).catch(() => null)) || {}) };
  const hiddenAll = await getHiddenExternalKeys();
  const eo = {};
  const sm = {};
  for (const [k, v] of Object.entries(eoAll)) if (v && keyBelongsToChannel(k, channelId)) eo[k] = v;
  for (const [k, v] of Object.entries(smAll)) if (v && keyBelongsToChannel(k, channelId)) sm[k] = v;
  const hidden = [...hiddenAll].filter(k => keyBelongsToChannel(k, channelId)).sort();
  const hiddenAt = {};
  const stamps = readHiddenStamps();
  for (const k of Object.keys(stamps).sort()) {
    const v = stamps[k];
    if (Array.isArray(v) && keyBelongsToChannel(k, channelId)) hiddenAt[k] = [v[0] ? 1 : 0, Number(v[1]) || 0];
  }
  return { eo, sm, hidden, hiddenAt };
}

/**
 * Incorpora las correcciones de un canal traídas de la videoteca. Lo que ya hay en este equipo
 * se respeta salvo que lo remoto sea más reciente (updated_at).
 */
export async function mergeChannelLocalCorrections({ eo = {}, sm = {}, hidden = [], hiddenAt = {} } = {}) {
  const newer = (a, b) => !a || (Number(b?.updated_at) || 0) > (Number(a?.updated_at) || 0);

  const eoStore = { ...readStore(EPISODE_OVERRIDES_KEY), ...((await kv.get(EPISODE_OVERRIDES_KEY).catch(() => null)) || {}) };
  let eoChanged = false;
  for (const [k, v] of Object.entries(eo || {})) {
    if (v && newer(eoStore[k], v)) { eoStore[k] = v; episodeOverridesMap.set(k, v); eoChanged = true; }
  }
  if (eoChanged) {
    try { localStorage.setItem(EPISODE_OVERRIDES_KEY, JSON.stringify(eoStore)); } catch (_) {}
    await kv.set(EPISODE_OVERRIDES_KEY, eoStore).catch(() => {});
  }

  const smStore = { ...readStore(SERIES_MOVES_KEY), ...((await kv.get(SERIES_MOVES_KEY).catch(() => null)) || {}) };
  let smChanged = false;
  for (const [k, v] of Object.entries(sm || {})) {
    if (v && newer(smStore[k], v)) { smStore[k] = v; seriesMovesMap.set(k, v); smChanged = true; }
  }
  if (smChanged) {
    try { localStorage.setItem(SERIES_MOVES_KEY, JSON.stringify(smStore)); } catch (_) {}
    await kv.set(SERIES_MOVES_KEY, smStore).catch(() => {});
  }

  // Ocultos: por clave gana la acción más reciente (ocultar o mostrar). La lista `hidden` sin fechas
  // (copias de versiones anteriores) solo añade claves sobre las que este equipo no ha decidido nada.
  const remoteAt = hiddenAt && typeof hiddenAt === "object" ? hiddenAt : {};
  const legacy = Array.isArray(hidden) ? hidden : [];
  if (legacy.length || Object.keys(remoteAt).length) {
    const set = await getHiddenExternalKeys();
    const stamps = readHiddenStamps();
    let changed = false;
    let stampsChanged = false;
    for (const [k, v] of Object.entries(remoteAt)) {
      if (!k || !Array.isArray(v)) continue;
      const at = Number(v[1]) || 0;
      const mine = stamps[k];
      if (mine && (Number(mine[1]) || 0) >= at) continue;
      stamps[k] = [v[0] ? 1 : 0, at];
      stampsChanged = true;
      if (v[0] && !set.has(k)) { set.add(k); changed = true; }
      if (!v[0] && set.has(k)) { set.delete(k); changed = true; }
    }
    for (const k of legacy) {
      if (!k || k in remoteAt || stamps[k]) continue;
      if (!set.has(k)) { set.add(k); changed = true; }
    }
    if (stampsChanged) writeHiddenStamps(stamps);
    if (changed) {
      const arr = Array.from(set);
      await kv.set(EXT_HIDDEN_KEY, arr).catch(() => {});
      try { localStorage.setItem("tg_ext_hidden_keys_v1", JSON.stringify(arr)); } catch (_) {}
    }
  }
  return { eoChanged, smChanged };
}
