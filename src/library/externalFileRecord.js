// src/library/externalFileRecord.js
/**
 * Ficha de un archivo de un canal EXTERNO (canal ajeno que solo se lee, nunca se escribe).
 *
 * Es la ÚNICA forma de crear la ficha de un vídeo externo: la usan el alta del canal, la
 * actualización rápida/completa y la copia guardada en la videoteca (sync/externalIndex.js).
 * Antes el alta y la actualización completa calculaban temporada/episodio de forma distinta
 * (una miraba el caption y la otra no), así que un escaneo completo podía agrupar distinto.
 *
 * La ficha se deriva solo de datos en bruto del mensaje; nada de lo que calcula el agrupador
 * se guarda aquí, de modo que reconstruir siempre da el mismo resultado.
 */
import { getFileName, parseCaption, parseEpisode, prettyName } from './parse.js';

/** Datos en bruto de un mensaje de Telegram con vídeo. */
export function rawFromExternalMessage(msg) {
  const doc = msg.document || msg.media?.document;
  const durAttr = doc?.attributes?.find(a => a.className === 'DocumentAttributeVideo');
  return {
    m: Number(msg.id),
    n: getFileName(msg) || '',
    c: msg.message || '',
    s: Number(doc?.size?.toString?.() || doc?.size || 0),
    d: Number(durAttr?.duration || 0),
    dt: Number(msg.date || 0),
    t: doc?.mimeType || 'video/mp4',
    e: Number(msg.editDate || 0),
  };
}

/** Forma compacta (la que viaja en el JSON de la videoteca). */
export function compactExternalFile(f) {
  const out = {
    m: Number(f.messageId),
    n: f.rawFileName || f.fileName || '',
    c: f.rawCaption || f.caption || '',
    s: Number(f.size) || 0,
    d: Number(f.duration) || 0,
    dt: Number(f.date) || 0,
  };
  if (f.mimeType && f.mimeType !== 'video/mp4') out.t = f.mimeType;
  if (f.editDate) out.e = Number(f.editDate) || 0;
  return out;
}

/**
 * Ficha completa a partir de los datos en bruto.
 * @param {object} channel  registro del canal externo (id virtual, categoría, etc.)
 * @param {string} virtualId id virtual del canal ("idCanal" o "idCanal_top_idTema")
 * @param {object} raw      { m, n, c, s, d, dt, t, e }
 */
export function buildExternalFileRecord(channel, virtualId, raw) {
  const id = Number(raw.m);
  const rawCaption = raw.c || '';
  const rawFileName = raw.n || '';
  const cap = parseCaption(rawCaption);
  const captionFileName = cap.fileName ? String(cap.fileName).trim() : null;
  const fileName = captionFileName || rawFileName || `video_${id}.mp4`;
  const isMovieByCaption = cap.mediaType === 'movie';
  const captionHasEpisode = !isMovieByCaption && Number.isInteger(cap.season) && Number.isInteger(cap.episode);

  let season = null;
  let episode = null;
  if (captionHasEpisode) {
    season = cap.season;
    episode = cap.episode;
  } else if (!isMovieByCaption) {
    const epFile = parseEpisode(fileName) || {};
    const epCap = parseEpisode(rawCaption) || {};
    season = (epFile.season > 0 ? epFile.season : epCap.season) || (cap.season != null ? cap.season : 0);
    episode = (epFile.episode > 0 ? epFile.episode : epCap.episode) || (cap.episode != null ? cap.episode : 0);
    if (!season && episode > 0) season = 1;
  }

  return {
    key: `${virtualId}:${id}`,
    channelId: String(virtualId),
    messageId: id,
    channel,
    fileName,
    captionFileName,
    rawFileName,
    rawCaption,
    caption: rawCaption,
    label: prettyName(fileName),
    section: cap.section || null,
    synopsis: cap.synopsis || null,
    mediaType: cap.mediaType || null,
    tmdbId: cap.tmdbId ? String(cap.tmdbId).trim() : null,
    imdbId: cap.imdbId ? String(cap.imdbId).trim() : null,
    rating: cap.rating ? Number(cap.rating) : null,
    ageRating: cap.ageRating || null,
    season,
    episode,
    captionEpisodeOverride: captionHasEpisode,
    size: Number(raw.s) || 0,
    duration: Number(raw.d) || 0,
    mimeType: raw.t || 'video/mp4',
    date: Number(raw.dt) || 0,
    editDate: Number(raw.e) || 0,
  };
}

/** Atajo: ficha directamente desde un mensaje de Telegram. */
export function externalRecordFromMessage(channel, virtualId, msg) {
  return buildExternalFileRecord(channel, virtualId, rawFromExternalMessage(msg));
}

/** Rehace las fichas de una lista existente desde sus datos en bruto (sin restos de agrupaciones previas). */
export function normalizeExternalFiles(channel, virtualId, files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  const seen = new Set();
  for (const f of files) {
    const id = Number(f?.messageId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(buildExternalFileRecord(channel, virtualId, compactExternalFile(f)));
  }
  out.sort((a, b) => b.messageId - a.messageId);
  return out;
}
