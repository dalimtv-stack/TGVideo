// src/library/fileRecord.js
/**
 * Construcción de la ficha de un archivo de vídeo a partir de sus datos "en bruto"
 * (nombre del documento, caption, tamaño, duración, mime, fecha).
 *
 * Es la ÚNICA forma de derivar una ficha: la usa el escaneo de canales (titles.js) y también
 * el índice compartido de la videoteca (sync/libraryIndex.js). Así un equipo que monta la
 * biblioteca desde el índice obtiene exactamente lo mismo que si hubiera escaneado el canal.
 * No toca el DOM ni Telegram.
 */
import { getFileName, parseCaption, parseEpisode, prettyName, isGenericEpisodeTitle, isMultiPartMasterFileName, cleanMultiPartBaseName, detectNumberedSeriesMap, getNumberedSeriesForFile } from './parse.js';

/** Datos en bruto de un mensaje de Telegram con vídeo. */
export function rawFromMessage(msg) {
  const doc = msg.document || msg.media?.document;
  const durAttr = doc?.attributes?.find(a => a.className === 'DocumentAttributeVideo');
  return {
    id: msg.id,
    date: msg.date || 0,
    editDate: msg.editDate || 0,
    rawCaption: msg.message || '',
    rawFileName: getFileName(msg) || '',
    docSize: Number(doc?.size?.toString?.() || doc?.size || 0),
    docDuration: durAttr?.duration || 0,
    docMime: doc?.mimeType || 'video/mp4',
  };
}

/** Ficha completa de un archivo (mismo formato que siempre ha usado la biblioteca). */
export function buildFileRecord(ch, raw) {
  const rawCaption = raw.rawCaption || '';
  const cap = parseCaption(rawCaption);
  const rawFileName = raw.rawFileName || '';
  const isMasterJson = isMultiPartMasterFileName(rawFileName) || Boolean(cap.partIds?.length);
  let captionFileName = cap.fileName ? cap.fileName.trim() : null;
  if (captionFileName && isMultiPartMasterFileName(captionFileName)) {
    captionFileName = cleanMultiPartBaseName(captionFileName);
  }
  const fileName = captionFileName || cleanMultiPartBaseName(rawFileName) || `video_${raw.id}`;
  const parsedFromName = parseEpisode(fileName);
  const parsedFromCaption = parseEpisode(rawCaption);
  // Si el caption dice explícitamente que es una película, nunca se trata como episodio
  const isMovieByCaption = cap.mediaType === 'movie';
  const captionHasEpisode = !isMovieByCaption && Number.isInteger(cap.season) && Number.isInteger(cap.episode);
  const ep = isMovieByCaption
    ? { season: null, episode: null }
    : captionHasEpisode
      ? { season: cap.season, episode: cap.episode }
      : ((parsedFromName?.season || parsedFromName?.episode) ? parsedFromName : parsedFromCaption);
  const finalSize = isMasterJson && cap.totalSize ? cap.totalSize : Number(raw.docSize || 0);
  const finalDuration = isMasterJson && cap.duration ? cap.duration : (raw.docDuration || 0);
  const finalMime = isMasterJson ? (fileName.endsWith('.mp4') ? 'video/mp4' : 'video/x-matroska') : (raw.docMime || 'video/mp4');
  return {
    key: `${ch.id}:${raw.id}`, channelId: String(ch.id), messageId: raw.id,
    channel: ch,
    fileName,
    captionFileName,
    rawFileName,
    rawCaption,
    caption: rawCaption,
    label: prettyName(fileName), section: cap.section || null,
    synopsis: cap.synopsis || null,
    episodeTitle: (!isGenericEpisodeTitle(cap.episodeTitle) ? cap.episodeTitle : null),
    mediaType: cap.mediaType || null,
    tmdbId: cap.tmdbId ? String(cap.tmdbId).trim() : null, imdbId: cap.imdbId ? String(cap.imdbId).trim() : null, rating: cap.rating ? Number(cap.rating) : null,
    director: cap.director || null,
    writer: cap.writer || null,
    cast: cap.cast || null,
    ageRating: cap.ageRating || null,
    captionSynopsis: cap.synopsis || null,
    captionTitle: cap.title || null,
    season: ep?.season, episode: ep?.episode, captionEpisodeOverride: captionHasEpisode,
    size: finalSize,
    duration: finalDuration, mimeType: finalMime, date: raw.date,
    editDate: raw.editDate || 0,
    isMultiPart: Boolean(isMasterJson),
    partIds: cap.partIds || [],
    metadata: {
      name: (!isGenericEpisodeTitle(cap.episodeTitle) ? cap.episodeTitle : undefined) || cap.title || undefined,
      overview: cap.synopsis || undefined,
      director: cap.director || undefined,
      writer: cap.writer || undefined,
      cast: cap.cast || undefined,
      rating: cap.rating ? Number(cap.rating) : undefined,
      ageRating: cap.ageRating || undefined,
      fromCaption: true,
    },
  };
}

/** En canales de Series, numera los episodios sin SxE a partir del patrón del canal. */
export function applyNumberedSeries(ch, files) {
  if (ch?.category !== 'Series' || !files?.length) return files;
  const numberedMap = detectNumberedSeriesMap(files);
  for (const f of files) {
    if (!f.season && !f.episode) {
      const numInfo = getNumberedSeriesForFile(f.captionFileName || f.fileName, numberedMap);
      if (numInfo) {
        f.season = numInfo.season;
        f.episode = numInfo.episode;
      }
    }
  }
  return files;
}

/** Forma compacta para el índice compartido: solo los datos en bruto (todo lo demás se deriva). */
export function compactFile(f) {
  const out = { m: Number(f.messageId), n: f.rawFileName || '', c: f.rawCaption || f.caption || '', s: Number(f.size) || 0, d: Number(f.duration) || 0, dt: Number(f.date) || 0 };
  if (f.mimeType && f.mimeType !== 'video/mp4') out.t = f.mimeType;
  if (f.editDate) out.e = Number(f.editDate) || 0;
  return out;
}

/** Ficha completa desde la forma compacta del índice. */
export function expandFile(ch, c) {
  return buildFileRecord(ch, {
    id: Number(c.m), date: c.dt || 0, editDate: c.e || 0, rawCaption: c.c || '', rawFileName: c.n || '',
    docSize: c.s || 0, docDuration: c.d || 0, docMime: c.t || 'video/mp4',
  });
}
