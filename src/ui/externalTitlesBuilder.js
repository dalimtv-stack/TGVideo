// src/ui/externalTitlesBuilder.js
// Construcción y agrupación de títulos para canales, grupos y temas externos.
import { applyEpisodeOverrides, applySeriesMoves, getEpisodeSeriesMove } from './externalTitlesCache.js';
import { isVideoMessage, getFileName, parseCaption, parseEpisode, identifiedMediaKind, detectTrailingSeriesMap, getTrailingSeriesForFile, detectNumberedSeriesMap, getNumberedSeriesForFile } from '../library/parse.js';
import { extractTitleAndYear, extractTitlesFromCaption, metadataMatchesNames, isGenreOnlyLine, parseTmdbId } from '../metadata/tmdb.js';
import { seriesNameFromFile, normalizeMovieKey, isGenericFileName, preferCaptionSeriesName } from '../library/titles.js';
import { getOverride, getOverrideByTmdbId } from '../metadata/overrides.js';

/** Nombres reales del archivo (nombre de fichero y títulos del caption) para validar identificaciones. */
function fileNameCandidates(files = []) {
  const names = [];
  for (const f of files.slice(0, 5)) {
    const fileTitle = extractTitleAndYear(f.captionFileName || f.fileName || f.label || '').title;
    if (fileTitle && !isGenericFileName(fileTitle) && !/^(?:video|file|document|input|stream)?[_\s]?\d+$/i.test(fileTitle)) names.push(fileTitle);
    for (const c of extractTitlesFromCaption(f.rawCaption || f.caption || '')) names.push(c.title);
  }
  return [...new Set(names.filter(Boolean))];
}

/** TMDB ID escrito en el caption del mensaje ("ID TMDB: 1562"), el único que es explícito. */
function captionTmdbId(f) {
  const id = parseCaption(f?.rawCaption || f?.caption || '').tmdbId;
  return id != null && id !== '' ? String(id).trim() : null;
}

/**
 * Identificación automática guardada que no tiene sentido para estos archivos:
 * - el nombre TMDB es solo un género ("Accion"), o
 * - es una SERIE y el nombre (ni el original ni los alternativos) se parece en nada a los archivos
 *   (p. ej. "Jurassic World. El renacer (2025).mp4" → serie "Accion" (2024), o
 *   "LA RED PURPURA 1X2.mp4" → serie "La caza" (2019)).
 * Antes, si los archivos tenían número de episodio, no se comparaba el nombre: así un episodio
 * acababa dentro de otra serie. Las identificaciones manuales (overrides) no pasan por aquí.
 */
function isImplausibleAutoMetadata(meta, files = []) {
  if (!meta || typeof meta !== 'object') return false;
  const metaName = meta.name || meta.title || '';
  // Si el propio caption trae ese TMDB ID, la identificación es explícita
  if (meta.id && files.some(f => captionTmdbId(f) === String(meta.id))) return false;
  if (metaName && isGenreOnlyLine(metaName)) return true;
  const isTv = identifiedMediaKind(meta) === 'tv' || meta.type === 'tv' || meta.type === 'serie';
  if (!isTv) return false;
  if (files.some(f => f.seriesMove)) return false; // Movido a mano: manda el usuario
  return !metadataMatchesNames(meta, fileNameCandidates(files));
}

function resolveExternalMetadata(id, tmdbId, files, virtualId, metadataMap = {}) {
  const rawVirtualId = String(virtualId || "").replace(/^ext-/, "");
  const extVirtualId = rawVirtualId ? `ext-${rawVirtualId}` : "";
  const firstMsgId = files[0]?.messageId;

  // 1. PRIORIDAD MÁXIMA: Overrides explícitos manuales del usuario (local y sincronizado)
  const idStr = String(id || "");
  const idRaw = idStr.replace(/^ext-/, "");
  const idExt = idRaw ? `ext-${idRaw}` : "";

  const override = getOverride(idStr) ||
    (idRaw ? getOverride(idRaw) : null) ||
    (idExt ? getOverride(idExt) : null) ||
    (firstMsgId && virtualId ? getOverride(`${virtualId}:${firstMsgId}`) : null) ||
    (firstMsgId && rawVirtualId ? getOverride(`${rawVirtualId}:${firstMsgId}`) : null) ||
    (firstMsgId && extVirtualId ? getOverride(`${extVirtualId}:${firstMsgId}`) : null) ||
    files.map(f => getOverride(f.key) || (f.messageId && virtualId ? getOverride(`${virtualId}:${f.messageId}`) : null) || (f.messageId && rawVirtualId ? getOverride(`${rawVirtualId}:${f.messageId}`) : null)).find(Boolean) ||
    (tmdbId ? getOverrideByTmdbId(tmdbId) : null);

  let finalMeta = null;
  if (override) {
    finalMeta = { ...override };
  } else {
    // 2. Metadatos manuales guardados en metadataMap
    const saved = metadataMap[idStr] ||
      (idRaw ? metadataMap[idRaw] : null) ||
      (idExt ? metadataMap[idExt] : null) ||
      (tmdbId ? (metadataMap[`tmdb_${tmdbId}`] || metadataMap[`tmdb:${tmdbId}`] || metadataMap[String(tmdbId)]) : null) ||
      (firstMsgId && virtualId ? metadataMap[`${virtualId}:${firstMsgId}`] : null) ||
      (firstMsgId && rawVirtualId ? metadataMap[`${rawVirtualId}:${firstMsgId}`] : null) ||
      files.map(f => metadataMap[f.key] || (f.messageId && virtualId ? metadataMap[`${virtualId}:${f.messageId}`] : null) || (f.messageId && rawVirtualId ? metadataMap[`${rawVirtualId}:${f.messageId}`] : null)).find(Boolean);

    if (saved && !isImplausibleAutoMetadata(saved, files)) {
      finalMeta = { ...saved };
    } else {
      if (saved) console.warn(`[externos] Identificación descartada por no corresponder al archivo: "${files[0]?.captionFileName || files[0]?.fileName || id}" → "${saved.name || saved.title}" (TMDB ${saved.id})`);
      // 3. Fallback: Metadatos previos del propio archivo (si vinieron de escaneo válido)
      const fileWithMeta = files.find(f => f.metadata && !isImplausibleAutoMetadata(f.metadata, [f]));
      if (fileWithMeta?.metadata) finalMeta = { ...fileWithMeta.metadata };
    }
  }

  if (finalMeta && typeof finalMeta === 'object') {
    if (!finalMeta.year) {
      const d = finalMeta.date || finalMeta.release_date || finalMeta.first_air_date;
      if (d) {
        const ym = String(d).match(/\b((?:19|20)\d{2})\b/);
        if (ym) finalMeta.year = ym[1];
      }
    }
  }
  return finalMeta;
}

/**
 * ¿El usuario (o una identificación previa) ya marcó este archivo como película?
 * Mira el tipo del caption y los overrides por mensaje y por TMDB ID.
 */
function fileIdentifiedKind(f, virtualId) {
  if (!f) return null;
  if (f.mediaType === 'movie' || f.mediaType === 'tv') return f.mediaType;
  const rawVirtualId = String(virtualId || '').replace(/^ext-/, '');
  const ov = (f.key ? getOverride(f.key) : null) ||
    (f.messageId && virtualId ? getOverride(`${virtualId}:${f.messageId}`) : null) ||
    (f.messageId && rawVirtualId ? getOverride(`${rawVirtualId}:${f.messageId}`) : null) ||
    (f.messageId && rawVirtualId ? getOverride(`ext-${rawVirtualId}:${f.messageId}`) : null) ||
    (f.tmdbId ? getOverrideByTmdbId(f.tmdbId) : null);
  return identifiedMediaKind(ov);
}

/**
 * Ficha y TMDB ID con los que se agrupa un episodio en un canal de series.
 * - Un TMDB ID del caption es explícito y siempre se respeta.
 * - Un TMDB ID que viene de una identificación automática anterior solo se usa si su ficha se parece
 *   al nombre de serie que trae el propio archivo. Si no (p. ej. "LA RED PURPURA 1X2" guardado como
 *   "La caza"), se ignora: antes ese ID metía el episodio dentro de la otra serie para siempre.
 * Si el archivo no trae nombre de serie (genérico), se conserva lo que hubiera, como antes.
 */
function fileSeriesIdentity(f, fileSeriesName, virtualId, metadataMap) {
  const ownId = f.tmdbId != null && f.tmdbId !== '' ? String(f.tmdbId).trim() : null;
  if (ownId && captionTmdbId(f) === ownId) {
    const meta = resolveExternalMetadata(null, ownId, [f], virtualId, metadataMap);
    return { meta: meta?.id ? meta : null, tmdbId: meta?.id || ownId };
  }
  const meta = resolveExternalMetadata(null, ownId, [f], virtualId, metadataMap);
  if (!fileSeriesName) return { meta: meta?.id ? meta : null, tmdbId: meta?.id || ownId };
  const names = [fileSeriesName, ...fileNameCandidates([f])];
  if (meta?.id && metadataMatchesNames(meta, names)) return { meta, tmdbId: meta.id };
  if (meta?.id || ownId) {
    console.warn(`[externos] TMDB ignorado para agrupar: "${f.captionFileName || f.fileName || f.messageId}" → "${meta?.name || meta?.title || ownId}" no corresponde a la serie "${fileSeriesName}"`);
  }
  // Metadatos sin ID (p. ej. datos del episodio) no sirven para decidir la serie
  return { meta: null, tmdbId: null };
}

/**
 * TMDB ID con el que se pueden juntar archivos de película/saga en un mismo título.
 * El del caption siempre vale; uno heredado de una identificación anterior solo si su ficha se
 * parece al nombre del archivo. Si no, se agrupa por nombre (y la ficha se busca por su clave).
 */
function groupingTmdbId(f) {
  const ownId = f?.tmdbId != null && f.tmdbId !== '' ? String(f.tmdbId).trim() : null;
  if (!ownId) return null;
  if (captionTmdbId(f) === ownId) return ownId;
  const meta = (f.metadata && String(f.metadata.id) === ownId ? f.metadata : null) || getOverrideByTmdbId(ownId);
  if (!meta) return ownId;
  return metadataMatchesNames(meta, fileNameCandidates([f])) ? ownId : null;
}

const GENERIC_SERIES_NAME_RE = /^(?:serie|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|video|file|input|\d+)$/i;

function isValidSeriesCandidate(name) {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length < 2) return false;
  if (GENERIC_SERIES_NAME_RE.test(trimmed)) return false;
  return true;
}

/**
 * Función modular y reutilizable para construir los títulos de la biblioteca
 * a partir de un registro de canal externo y su lista de archivos de vídeo detectados.
 */
export function buildTitlesForExternalChannel(channelRecord, detectedFiles, metadataMap = {}) {
  const generatedTitles = [];
  const virtualId = String(channelRecord.id);
  const category = channelRecord.category || 'Películas';
  const groupName = channelRecord.group || channelRecord.name || channelRecord.title || 'Externo';

  applyEpisodeOverrides(detectedFiles);

  // Archivos guardados en caché con un "TMDB ID" que en realidad era la nota del caption
  // ("TMDB: 7,0/10"): se limpian para que no agrupen películas distintas con la misma nota.
  for (const f of detectedFiles) {
    if (!f) continue;
    if (f.tmdbId != null && f.tmdbId !== '' && !parseTmdbId(f.tmdbId)) f.tmdbId = null;
    if (f.imdbId && !/^tt\d{5,}$/i.test(String(f.imdbId).trim())) f.imdbId = null;
  }

  // Normalizar y asegurar temporada/episodio en todos los archivos detectados
  for (const f of detectedFiles) {
    if (!f) continue;
    // Película ya identificada: nunca se le asignan temporada/episodio
    if (fileIdentifiedKind(f, virtualId) === 'movie') {
      f.identifiedAsMovie = true;
      f.season = null;
      f.episode = null;
      continue;
    }
    if (!f.season || f.season <= 0 || !f.episode || f.episode <= 0) {
      const epFile = parseEpisode(f.captionFileName || f.fileName || f.label || '');
      const epCap = parseEpisode(f.rawCaption || f.caption || '');
      const sDet = epFile.season > 0 ? epFile.season : epCap.season;
      const eDet = epFile.episode > 0 ? epFile.episode : epCap.episode;
      if (sDet > 0 && (!f.season || f.season <= 0)) f.season = sDet;
      if (eDet > 0 && (!f.episode || f.episode <= 0)) f.episode = eDet;
    }
    if (f.season === 0 && (!f.isSpecial && !/especial|extra/i.test(f.captionFileName || f.fileName || f.label || ''))) {
      f.season = 1;
    }
  }

  const trailingSeriesMap = detectTrailingSeriesMap(detectedFiles);

  if (category === 'Películas') {
    const movieMap = new Map();
    const seriesDetectedMap = new Map();

    for (const f of detectedFiles) {
      const trailingInfo = f.identifiedAsMovie ? null : getTrailingSeriesForFile(f.captionFileName || f.fileName, trailingSeriesMap);
      if (trailingInfo?.candidate && isValidSeriesCandidate(trailingInfo.candidate)) {
        const normKey = normalizeMovieKey(trailingInfo.candidate);
        if (!seriesDetectedMap.has(normKey)) {
          seriesDetectedMap.set(normKey, {
            id: `${virtualId}#${trailingInfo.candidate}`,
            nombre: trailingInfo.candidate,
            yearHint: trailingInfo.year || null,
            files: [f],
            tmdbId: captionTmdbId(f),
            imdbId: f.imdbId || null,
          });
        } else {
          const sGrp = seriesDetectedMap.get(normKey);
          sGrp.files.push(f);
          if (!sGrp.tmdbId && captionTmdbId(f)) sGrp.tmdbId = captionTmdbId(f);
          if (!sGrp.yearHint && trailingInfo.year) sGrp.yearHint = trailingInfo.year;
        }
        continue;
      }

      const targetFileName = f.captionFileName || f.fileName || f.label;
      const fileParsed = extractTitleAndYear(targetFileName);
      const isGeneric = /^(video|file|document|input|stream)?_?\d+(\.[a-zA-Z0-9]+)?$/i.test(String(targetFileName || "").trim());

      let parsed = null;
      if (!isGeneric && fileParsed.title) {
        parsed = fileParsed;
      } else {
        const captionCand = extractTitlesFromCaption(f.rawCaption || f.caption || "")[0];
        parsed = captionCand || fileParsed;
      }
      const baseName = parsed.title || f.label;
      const finalYear = parsed.year || fileParsed.year || null;
      const groupTmdb = groupingTmdbId(f);
      const key = groupTmdb ? `tmdb_${groupTmdb}` : `${baseName.toLowerCase().trim()}_${finalYear || ""}`;

      if (!movieMap.has(key)) {
        movieMap.set(key, {
          id: `${virtualId}:${f.messageId}`,
          nombre: baseName,
          yearHint: finalYear,
          files: [f],
          tmdbId: groupTmdb,
          imdbId: f.imdbId || null,
        });
      } else {
        const grp = movieMap.get(key);
        grp.files.push(f);
        if (!grp.tmdbId && groupTmdb) grp.tmdbId = groupTmdb;
        if (!grp.yearHint && finalYear) grp.yearHint = finalYear;
      }
    }

    for (const sGrp of seriesDetectedMap.values()) {
      sGrp.files.sort((a, b) => ((Number(a.season) || 1) - (Number(b.season) || 1)) || ((Number(a.episode) || 1) - (Number(b.episode) || 1)) || ((Number(b.size) || 0) - (Number(a.size) || 0)) || (a.date - b.date));
      const savedMeta = resolveExternalMetadata(sGrp.id, sGrp.tmdbId, sGrp.files, virtualId, metadataMap);
      // Si el grupo ya se identificó como película (manual o TMDB), se respeta: se crea como película
      if (identifiedMediaKind(savedMeta) === 'movie') {
        for (const f of sGrp.files) { f.identifiedAsMovie = true; f.season = null; f.episode = null; }
        sGrp.files.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || (b.date || 0) - (a.date || 0));
        const movieObj = {
          id: String(sGrp.id),
          tipo: 'pelicula',
          isSaga: false,
          isCollection: savedMeta?.type === 'collection' || Boolean(savedMeta?.collection),
          collection: savedMeta?.collection || null,
          grupo: groupName,
          nombre: savedMeta?.name || savedMeta?.title || sGrp.nombre,
          yearHint: savedMeta?.year || sGrp.yearHint,
          origen: { tipo: 'externo', channelId: String(virtualId), messageId: sGrp.files[0].messageId },
          channel: channelRecord,
          archivos: sGrp.files,
          ultimoMensajeFecha: sGrp.files.reduce((m, f) => Math.max(m, f.date || 0), 0),
          tmdbId: savedMeta?.id || sGrp.tmdbId || null,
          imdbId: savedMeta?.imdbId || sGrp.imdbId || null,
          metadata: savedMeta || null,
        };
        if (savedMeta?.poster) movieObj.poster = savedMeta.poster;
        if (savedMeta?.background || savedMeta?.backdrop) movieObj.backdrop = savedMeta.background || savedMeta.backdrop;
        generatedTitles.push(movieObj);
        continue;
      }
      const titleObj = {
        id: String(sGrp.id),
        tipo: 'serie',
        isSaga: false,
        grupo: groupName,
        nombre: savedMeta?.name || savedMeta?.title || sGrp.nombre,
        yearHint: savedMeta?.year || sGrp.yearHint,
        origen: { tipo: 'externo', channelId: String(virtualId), messageId: sGrp.files[0].messageId },
        channel: { ...channelRecord, category: 'Series' },
        archivos: sGrp.files,
        ultimoMensajeFecha: sGrp.files.reduce((m, f) => Math.max(m, f.date || 0), 0),
        tmdbId: savedMeta?.id || sGrp.tmdbId || null,
        imdbId: savedMeta?.imdbId || sGrp.imdbId || null,
        metadata: savedMeta || null,
      };
      if (savedMeta?.poster) titleObj.poster = savedMeta.poster;
      if (savedMeta?.background || savedMeta?.backdrop) titleObj.backdrop = savedMeta.background || savedMeta.backdrop;
      generatedTitles.push(titleObj);
    }

    for (const grp of movieMap.values()) {
      grp.files.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || (b.date || 0) - (a.date || 0));
      const savedMeta = resolveExternalMetadata(grp.id, grp.tmdbId, grp.files, virtualId, metadataMap);
      const isCollection = savedMeta?.type === 'collection' || savedMeta?.collection;
      const titleObj = {
        id: String(grp.id),
        tipo: 'pelicula',
        isSaga: false,
        isCollection: Boolean(isCollection),
        collection: savedMeta?.collection || null,
        grupo: groupName,
        nombre: savedMeta?.name || savedMeta?.title || grp.nombre,
        yearHint: savedMeta?.year || grp.yearHint,
        origen: { tipo: 'externo', channelId: String(virtualId), messageId: grp.files[0].messageId },
        channel: channelRecord,
        archivos: grp.files,
        ultimoMensajeFecha: grp.files.reduce((m, f) => Math.max(m, f.date || 0), 0),
        tmdbId: savedMeta?.id || grp.tmdbId || null,
        imdbId: savedMeta?.imdbId || grp.imdbId || null,
        metadata: savedMeta || null,
      };
      if (savedMeta?.poster) titleObj.poster = savedMeta.poster;
      if (savedMeta?.background || savedMeta?.backdrop) titleObj.backdrop = savedMeta.background || savedMeta.backdrop;
      generatedTitles.push(titleObj);
    }
  } else if (category === 'Sagas') {
    const sagaMap = new Map();
    for (const f of detectedFiles) {
      const targetFileName = f.captionFileName || f.fileName || f.label;
      const fileParsed = extractTitleAndYear(targetFileName);
      const isGeneric = /^(video|file|document|input|stream)?_?\d+(\.[a-zA-Z0-9]+)?$/i.test(String(targetFileName || "").trim());

      let parsed = null;
      if (!isGeneric && fileParsed.title) {
        parsed = fileParsed;
      } else {
        const captionCand = extractTitlesFromCaption(f.rawCaption || f.caption || "")[0];
        parsed = captionCand || fileParsed;
      }
      const baseName = parsed.title || f.label;
      const finalYear = parsed.year || fileParsed.year || null;
      const groupTmdb = groupingTmdbId(f);
      const key = groupTmdb ? `tmdb_${groupTmdb}` : `${baseName.toLowerCase().trim()}_${finalYear || ""}`;

      if (!sagaMap.has(key)) {
        sagaMap.set(key, {
          id: `${virtualId}:${f.messageId}`,
          nombre: baseName,
          yearHint: finalYear,
          files: [f],
          tmdbId: groupTmdb,
          imdbId: f.imdbId || null,
        });
      } else {
        const grp = sagaMap.get(key);
        grp.files.push(f);
        if (!grp.tmdbId && groupTmdb) grp.tmdbId = groupTmdb;
        if (!grp.yearHint && finalYear) grp.yearHint = finalYear;
      }
    }

    for (const grp of sagaMap.values()) {
      grp.files.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || (b.date || 0) - (a.date || 0));
      const savedMeta = resolveExternalMetadata(grp.id, grp.tmdbId, grp.files, virtualId, metadataMap);
      const titleObj = {
        id: String(grp.id),
        tipo: 'pelicula',
        isSaga: true,
        grupo: groupName,
        nombre: savedMeta?.name || savedMeta?.title || grp.nombre,
        yearHint: savedMeta?.year || grp.yearHint,
        origen: { tipo: 'externo', channelId: String(virtualId), messageId: grp.files[0].messageId },
        channel: channelRecord,
        archivos: grp.files,
        ultimoMensajeFecha: grp.files.reduce((m, f) => Math.max(m, f.date || 0), 0),
        tmdbId: savedMeta?.id || grp.tmdbId || null,
        imdbId: savedMeta?.imdbId || grp.imdbId || null,
        metadata: savedMeta || null,
      };
      if (savedMeta?.poster) titleObj.poster = savedMeta.poster;
      if (savedMeta?.background || savedMeta?.backdrop) titleObj.backdrop = savedMeta.background || savedMeta.backdrop;
      generatedTitles.push(titleObj);
    }
  } else if (category === 'Series') {
    // Procesar en orden cronológico por messageId para agrupar episodios que van seguidos
    const sortedDetectedFiles = [...detectedFiles].filter(f => !f.identifiedAsMovie).sort((a, b) => (Number(a.messageId) || 0) - (Number(b.messageId) || 0) || ((a.date || 0) - (b.date || 0)));
    const numberedSeriesMap = detectNumberedSeriesMap(detectedFiles);

    const seriesTmdbMap = new Map();
    const seriesNameMap = new Map();
    const unknownGroups = [];

    let currentUnknownGroup = null;
    let unknownCounter = 0;
    let lastEpNumber = null;
    let lastSeasonNumber = null;
    let lastMsgId = null;

    for (const f of sortedDetectedFiles) {
      const trailingInfo = getTrailingSeriesForFile(f.captionFileName || f.fileName, trailingSeriesMap);
      const numberedInfo = getNumberedSeriesForFile(f.captionFileName || f.fileName, numberedSeriesMap);
      const prefixCandidate = seriesNameFromFile(f.captionFileName || f.fileName, trailingSeriesMap, numberedSeriesMap);

      // Nombre de serie que trae el propio archivo (nombre de fichero o, si es genérico, el caption)
      let fileSeriesName = null;
      let fromNumbered = false;
      const capPreferred = (!trailingInfo?.candidate && !numberedInfo?.candidate)
        ? preferCaptionSeriesName(f.captionFileName || f.fileName || '', f.rawCaption || f.caption || '')
        : null;
      if (capPreferred && isValidSeriesCandidate(capPreferred.name)) {
        // El archivo no trae temporada/episodio ("online - Movistar Plus+.mp4") y el caption sí
        fileSeriesName = capPreferred.name;
        if (capPreferred.year && !f.yearHint) f.yearHint = capPreferred.year;
      } else if (isValidSeriesCandidate(trailingInfo?.candidate)) {
        fileSeriesName = trailingInfo.candidate;
      } else if (isValidSeriesCandidate(numberedInfo?.candidate)) {
        fileSeriesName = numberedInfo.candidate;
        fromNumbered = true;
      } else if (isValidSeriesCandidate(prefixCandidate)) {
        fileSeriesName = prefixCandidate;
      } else if (f.rawCaption || f.caption) {
        const rawCap = f.rawCaption || f.caption;
        const capSeries = seriesNameFromFile(rawCap);
        if (isValidSeriesCandidate(capSeries)) {
          fileSeriesName = capSeries;
          const capYear = extractTitleAndYear(rawCap).year;
          if (capYear && !f.yearHint) f.yearHint = capYear;
        } else {
          const capCand = extractTitlesFromCaption(rawCap)[0];
          if (isValidSeriesCandidate(capCand?.title)) {
            fileSeriesName = capCand.title;
            if (capCand.year && !f.yearHint) f.yearHint = capCand.year;
          }
        }
      }

      const { meta: fMeta, tmdbId: fileTmdbId } = fileSeriesIdentity(f, fileSeriesName, virtualId, metadataMap);

      let knownName = null;
      const manualMove = getEpisodeSeriesMove(f) || f.seriesMove;
      if (manualMove && (manualMove.targetSeriesName || manualMove.targetTitleName)) {
        knownName = manualMove.targetSeriesName || manualMove.targetTitleName;
        if (Number.isInteger(manualMove.season)) f.season = manualMove.season;
        if (Number.isInteger(manualMove.episode)) f.episode = manualMove.episode;
      } else if (fMeta?.id && isValidSeriesCandidate(fMeta.name || fMeta.title)) {
        knownName = fMeta.name || fMeta.title;
      } else if (fileSeriesName) {
        knownName = fileSeriesName;
        if (fromNumbered) {
          if (!f.season || f.season === 0) f.season = numberedInfo.season;
          if (!f.episode || f.episode === 0) f.episode = numberedInfo.episode;
        }
      }

      if (!f.season || f.season <= 0) {
        const epF = parseEpisode(f.captionFileName || f.fileName || f.label || '');
        const epC = parseEpisode(f.rawCaption || f.caption || '');
        const s = epF.season > 0 ? epF.season : epC.season;
        f.season = s > 0 ? s : 1;
      }
      if (!f.episode || f.episode <= 0) {
        const epF = parseEpisode(f.captionFileName || f.fileName || f.label || '');
        const epC = parseEpisode(f.rawCaption || f.caption || '');
        const e = epF.episode > 0 ? epF.episode : epC.episode;
        if (e > 0) f.episode = e;
      }

      // Si el episodio tiene TMDB ID o nombre de serie válido
      if (fileTmdbId || knownName) {
        // Interrumpir cualquier serie desconocida activa
        currentUnknownGroup = null;
        lastEpNumber = null;
        lastSeasonNumber = null;
        lastMsgId = null;

        const sName = knownName || `Serie TMDB ${fileTmdbId}`;
        const cleanBase = normalizeMovieKey(sName).replace(/(?:19|20)\d{2}/g, '');
        const fileYear = trailingInfo?.year || fMeta?.year || null;

        let grp = null;
        if (fileTmdbId && seriesTmdbMap.has(String(fileTmdbId))) {
          grp = seriesTmdbMap.get(String(fileTmdbId));
        } else if (cleanBase && seriesNameMap.has(cleanBase)) {
          grp = seriesNameMap.get(cleanBase);
        }

        if (!grp) {
          grp = {
            id: `${virtualId}#${sName}`,
            nombre: sName,
            yearHint: fileYear,
            files: [f],
            tmdbId: fileTmdbId,
            imdbId: fMeta?.imdbId || f.imdbId || null,
            metadata: fMeta || null,
          };
          if (fileTmdbId) seriesTmdbMap.set(String(fileTmdbId), grp);
          if (cleanBase) seriesNameMap.set(cleanBase, grp);
        } else {
          grp.files.push(f);
          if (!grp.tmdbId && fileTmdbId) {
            grp.tmdbId = fileTmdbId;
            seriesTmdbMap.set(String(fileTmdbId), grp);
          }
          if (!grp.yearHint && fileYear) grp.yearHint = fileYear;
          if (!grp.metadata && fMeta) grp.metadata = fMeta;
          if (fMeta?.name && grp.nombre !== fMeta.name) grp.nombre = fMeta.name;
        }
        continue;
      }

      // Si no se sabe de qué serie son: los episodios van todos seguidos.
      // Se agrupan como "Serie desconocida [0-100]" asignando un número secuencial según se encuentran.
      const ep = parseEpisode(f.captionFileName || f.fileName || f.label);
      const currentSeason = ep.season || 1;
      const currentEpisode = ep.episode || 0;
      const currentMsgId = Number(f.messageId) || 0;

      let startNewUnknown = false;
      if (!currentUnknownGroup) {
        startNewUnknown = true;
      } else if (currentSeason < (lastSeasonNumber || 1)) {
        // La temporada retrocedió -> nueva serie
        startNewUnknown = true;
      } else if (currentEpisode === 1 && (lastEpNumber || 0) > 1 && currentSeason <= (lastSeasonNumber || 1)) {
        // El episodio se reinició a 1 tras varios episodios -> nueva serie
        startNewUnknown = true;
      } else if (currentSeason === (lastSeasonNumber || 1) && currentEpisode > 0 && (lastEpNumber || 0) > 0 && currentEpisode < (lastEpNumber || 0)) {
        // En la misma temporada el episodio retrocedió -> nueva serie
        startNewUnknown = true;
      } else if (lastMsgId && (currentMsgId - lastMsgId > 150)) {
        // Salto excesivo de mensajes en el chat
        startNewUnknown = true;
      }

      if (startNewUnknown) {
        unknownCounter++;
        const unknownName = `Serie desconocida ${unknownCounter}`;
        currentUnknownGroup = {
          id: `${virtualId}#desconocida_${unknownCounter}`,
          nombre: unknownName,
          yearHint: null,
          files: [f],
          tmdbId: null,
          imdbId: null,
          metadata: null,
          isUnknownSeries: true,
        };
        unknownGroups.push(currentUnknownGroup);
      } else {
        currentUnknownGroup.files.push(f);
      }

      if (currentEpisode > 0) lastEpNumber = currentEpisode;
      if (currentSeason > 0) lastSeasonNumber = currentSeason;
      lastMsgId = currentMsgId;
    }

    const uniqueGroups = new Set([...seriesTmdbMap.values(), ...seriesNameMap.values(), ...unknownGroups]);
    for (const grp of uniqueGroups) {
      grp.files.sort((a, b) => ((Number(a.season) || 1) - (Number(b.season) || 1)) || ((Number(a.episode) || 1) - (Number(b.episode) || 1)) || ((Number(b.size) || 0) - (Number(a.size) || 0)) || (a.date - b.date));
      const savedMeta = grp.metadata || resolveExternalMetadata(grp.id, grp.tmdbId, grp.files, virtualId, metadataMap);
      const isUnknown = grp.isUnknownSeries && !savedMeta?.id;
      const titleObj = {
        id: String(grp.id),
        tipo: 'serie',
        isSaga: false,
        grupo: groupName,
        nombre: savedMeta?.name || savedMeta?.title || grp.nombre,
        yearHint: savedMeta?.year || grp.yearHint,
        origen: { tipo: 'externo', channelId: String(virtualId) },
        channel: channelRecord,
        archivos: grp.files,
        ultimoMensajeFecha: grp.files.reduce((m, f) => Math.max(m, f.date || 0), 0),
        tmdbId: savedMeta?.id || grp.tmdbId || null,
        imdbId: savedMeta?.imdbId || grp.imdbId || null,
        metadata: savedMeta || null,
        isUnknownSeries: isUnknown,
      };
      if (savedMeta?.poster) titleObj.poster = savedMeta.poster;
      if (savedMeta?.background || savedMeta?.backdrop) titleObj.backdrop = savedMeta.background || savedMeta.backdrop;
      generatedTitles.push(titleObj);
    }

    // Películas colocadas por error en un canal de series, pero ya identificadas como película
    for (const f of detectedFiles.filter(x => x.identifiedAsMovie)) {
      const mId = `${virtualId}:${f.messageId}`;
      const savedMeta = resolveExternalMetadata(mId, f.tmdbId, [f], virtualId, metadataMap);
      const movieObj = {
        id: mId,
        tipo: 'pelicula',
        isSaga: false,
        isCollection: savedMeta?.type === 'collection' || Boolean(savedMeta?.collection),
        collection: savedMeta?.collection || null,
        grupo: groupName,
        nombre: savedMeta?.name || savedMeta?.title || extractTitleAndYear(f.captionFileName || f.fileName || f.label || '').title || f.label,
        yearHint: savedMeta?.year || null,
        origen: { tipo: 'externo', channelId: String(virtualId), messageId: f.messageId },
        channel: { ...channelRecord, category: 'Películas' },
        archivos: [f],
        ultimoMensajeFecha: f.date || 0,
        tmdbId: savedMeta?.id || f.tmdbId || null,
        imdbId: savedMeta?.imdbId || f.imdbId || null,
        metadata: savedMeta || null,
      };
      if (savedMeta?.poster) movieObj.poster = savedMeta.poster;
      if (savedMeta?.background || savedMeta?.backdrop) movieObj.backdrop = savedMeta.background || savedMeta.backdrop;
      generatedTitles.push(movieObj);
    }
  } else {
    // Modo genérico / Documentales / Deportes / Música
    const sortedFiles = [...detectedFiles].sort((a, b) => (b.date || 0) - (a.date || 0));
    const targetTmdb = sortedFiles.find(f => f.tmdbId)?.tmdbId || null;
    const savedMeta = resolveExternalMetadata(virtualId, targetTmdb, sortedFiles, virtualId, metadataMap);
    const titleObj = {
      id: virtualId,
      tipo: category === 'Deportes' ? 'deporte' : category === 'Música' ? 'musica' : 'documental',
      isSaga: false,
      grupo: groupName,
      nombre: savedMeta?.name || savedMeta?.title || channelRecord.title || groupName,
      yearHint: savedMeta?.year || null,
      origen: { tipo: 'externo', channelId: String(virtualId) },
      channel: channelRecord,
      archivos: sortedFiles,
      ultimoMensajeFecha: sortedFiles[0]?.date || 0,
      tmdbId: savedMeta?.id || targetTmdb || null,
      imdbId: savedMeta?.imdbId || null,
      metadata: savedMeta || null,
    };
    if (savedMeta?.poster) titleObj.poster = savedMeta.poster;
    if (savedMeta?.background || savedMeta?.backdrop) titleObj.backdrop = savedMeta.background || savedMeta.backdrop;
    generatedTitles.push(titleObj);
  }

  return applySeriesMoves(generatedTitles);
}
