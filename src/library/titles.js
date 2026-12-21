// src/library/titles.js
export function isExternalTitle(t) {
  return Boolean(
    t?.origen?.tipo === "externo" ||
    t?.channel?.isExternal ||
    t?.isExternal ||
    (typeof t?.channel?.id === "string" && (t.channel.id.includes("_top_") || t.channel.id.startsWith("ext-"))) ||
    (typeof t?.id === "string" && t.id.startsWith("ext-"))
  );
}

export function needsTmdbEnrichment(t) {
  if (!t) return false;
  // v0.9.95: Deportes y Música nunca se identifican con TMDB (sus datos vienen del caption). Antes
  // contaban siempre como «pendientes» y en cada arranque lanzaban la pasada de TMDB y una reescritura
  // completa de la videoteca guardada para nada.
  if (t.tipo !== 'pelicula' && t.tipo !== 'serie') return false;
  if (!t.metadata) return true;
  if (t.metadata.fromCaption) return true;
  if (!t.metadata.poster) return true;
  if (t.isSaga && Array.isArray(t.archivos)) {
    return t.archivos.some(f => !f.metadata || f.metadata.fromCaption || !f.metadata.poster);
  }
  return false;
}

/**
 * Capa de datos: convierte canales (dedicados, contenedores de año y macro) en "Títulos" unificados.
 * No toca el DOM.
 */
import { applyLibraryCustomizations } from './libraryCustom.js';
import { isVideoMessage, parseEpisode, prettyEpisodeName, detectTrailingSeriesMap, getTrailingSeriesForFile, detectNumberedSeriesMap, getNumberedSeriesForFile, isSeriesSynopsis, cleanMultiPartBaseName } from './parse.js';
import { buildFileRecord, rawFromMessage, applyNumberedSeries } from './fileRecord.js';
import { applySeriesMoves } from '../ui/externalTitlesCache.js';
import { splitBySection } from './macro.js';
import { sportsCaptionDate } from '../upload/sportsCaption.js';
import { noteSportsArtMessage } from '../sports/sportsArtStore.js';
import { parseChannelTitle } from './channels.js';
import { extractTitleAndYear, extractTitlesFromCaption } from '../metadata/tmdb.js';

export async function scanFiles(client, peer, ch, prevTop = 0) {
  if (!client) return [];
  const files = [];
  try {
    for await (const msg of client.iterMessages(peer, { waitTime: 0.25 })) {
      if (prevTop && msg.id <= prevTop) {
        // Parada anticipada: ya alcanzamos mensajes existentes en la caché previa
        break;
      }
      if (!isVideoMessage(msg)) {
        // Fotos «#TGVideoPortada» de un canal propio de deportes = portadas de competición / partido
        if (ch.category === 'Deportes' && msg.photo) noteSportsArtMessage(ch, msg);
        continue;
      }
      files.push(buildFileRecord(ch, rawFromMessage(msg)));
    }
  } catch (err) {
    console.warn("[titles] Error escaneando canal", ch.title, err?.message || err);
    // Un escaneo completo cortado a medias no debe sustituir a la caché: se avisa al llamador.
    if (!prevTop) throw err;
  }
  return applyNumberedSeries(ch, files);
}

function sortFiles(files, tipo) {
  if (tipo === 'deporte') {
    // Partidos por su fecha ("Fecha:" del caption) y, dentro de cada partido, sus partes en el orden
    // en que se subieron (1ª parte, 2ª parte, resumen…). Sin fecha en el caption cuenta la de subida.
    const matchDay = (f) => sportsCaptionDate(f.rawCaption || f.caption || '') || ((f.date || 0) * 1000);
    return files.sort((a, b) => (matchDay(a) - matchDay(b)) || ((a.date || 0) - (b.date || 0)) || ((Number(a.messageId) || 0) - (Number(b.messageId) || 0)));
  }
  if (tipo === 'pelicula') {
    return files.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || (b.date || 0) - (a.date || 0));
  }
  return files.sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || ((Number(b.size) || 0) - (Number(a.size) || 0)) || (a.date - b.date));
}

function makeTitle({ id, ch, name, origen, seccion, files }) {
  // Deportes y Música nunca se convierten en serie/película por números del nombre ("2x1", "T3"…)
  const fixedKind = ch.category === 'Deportes' || ch.category === 'Música';
  const allMovieByCaption = Array.isArray(files) && files.length > 0 && files.every(f => f.mediaType === 'movie');
  const allTvByCaption = Array.isArray(files) && files.length > 0 && files.every(f => f.mediaType === 'tv');
  const hasSeriesFiles = !fixedKind && !allMovieByCaption && (allTvByCaption || (files && files.some(f => f.mediaType !== 'movie' && (
    (Number(f.season) > 0 || Number(f.episode) > 0) ||
    f.captionEpisodeOverride ||
    parseEpisode(f.captionFileName || f.fileName || f.label)?.season > 0 ||
    parseEpisode(f.captionFileName || f.fileName || f.label)?.episode > 0
  ))));
  let tipo = ch.category === 'Películas' ? 'pelicula' : ch.category === 'Series' ? 'serie' : ch.category === 'Deportes' ? 'deporte' : ch.category === 'Música' ? 'musica' : 'serie';
  if (hasSeriesFiles) {
    tipo = 'serie';
  } else if (allMovieByCaption && (tipo === 'serie' || tipo === 'pelicula')) {
    tipo = 'pelicula';
  }
  sortFiles(files, tipo);
  const parsedName = extractTitleAndYear(name);
  const fileYear = files.map(f => f.yearHint || extractTitleAndYear(f.captionFileName || f.fileName || f.label).year).find(Boolean) || null;
  const yearHint = parsedName.year || fileYear || null;

  const firstWithMeta = files.find(f => f.tmdbId || f.synopsis || f.captionSynopsis || f.director || f.cast || f.rating);
  const captionMetadata = firstWithMeta ? {
    id: firstWithMeta.tmdbId || null,
    name: name,
    title: name,
    overview: firstWithMeta.captionSynopsis || firstWithMeta.synopsis || '',
    director: firstWithMeta.director || '',
    writer: firstWithMeta.writer || '',
    cast: firstWithMeta.cast || '',
    rating: firstWithMeta.rating || null,
    ageRating: firstWithMeta.ageRating || '',
    imdbId: firstWithMeta.imdbId || '',
    year: yearHint || '',
    type: tipo === 'serie' ? 'tv' : (tipo === 'pelicula' ? 'movie' : undefined),
    fromCaption: true,
  } : null;

  return {
    id: String(id), tipo, grupo: ch.group, nombre: name,
    origen: { tipo: origen, channelId: String(ch.id), seccion: seccion || null },
    channel: ch, archivos: files,
    ultimoMensajeFecha: files.reduce((m, f) => Math.max(m, f.date), 0),
    tmdbId: files.find(f => f.tmdbId)?.tmdbId || null,
    imdbId: files.find(f => f.imdbId)?.imdbId || null,
    yearHint,
    metadata: captionMetadata || undefined,
  };
}

const YEAR_RE = /\b((?:19|20)\d{2})\b/;
const YEAR_GROUP_RE = /^(?:por\s+año|por\s+ano|años|anos|décadas|decadas|por\s+década|por\s+decada)$/i;

export function isGenericFileName(name = '') {
  const clean = String(name || '')
    .trim()
    .replace(/\.[a-zA-Z0-9]{2,5}$/i, '')
    .replace(/^[\[\(].*?[\]\)]\s*/, '');
  if (!clean || clean.length < 2) return true;
  return (
    /^(?:video|vid|mov|img|file|document|input|stream|pvi)?[-_ ]?\d{4}[-_ ]?\d{2}[-_ ]?\d{2}/i.test(clean) ||
    /^(?:video|vid|file|document|input|stream|pvi)?[-_ ]?\d+$/i.test(clean) ||
    /^(?:serie|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|\d+)$/i.test(clean)
  );
}

// Nombre de la serie a partir del archivo: texto anterior a S01E02 / 1x02 / T1E02 / T01, E04 / Lupin T1 C01
export function seriesNameFromFile(fileName = '', trailingMap = null, numberedMap = null) {
  if (isGenericFileName(fileName)) return null;
  if (trailingMap) {
    const trailingInfo = getTrailingSeriesForFile(fileName, trailingMap);
    if (trailingInfo?.candidate) return trailingInfo.candidate;
  }
  if (numberedMap) {
    const numInfo = getNumberedSeriesForFile(fileName, numberedMap);
    if (numInfo?.candidate) return numInfo.candidate;
  }
  let base = String(fileName).replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts)$/i, '').replace(/[._]+/g, ' ');
  // Quitar etiquetas iniciales de canal: [Canal], (Canal), @Canal
  base = base.replace(/^\s*(?:\[[^\]]+\]|\([^)]+\)|@[A-Za-z0-9_]+)\s*/i, '');

  // Patrón robusto para detectar inicio de temporada/episodio con comas, guiones o espacios
  const epPattern = /(?:(?:[ST]|temp(?:orada)?|season)[\s,–—.:_-]*\d{1,2}[\s,–—.:_-]*(?:[EC]|ep(?:isodio)?|cap(?:[ií]tulo)?|ch(?:apter)?)[\s,–—.:_-]*\d{1,4}|\d{1,2}\s*[x×]\s*\d{1,4}|(?:[ST]|temp(?:orada)?|season)[\s,–—.:_-]*\d{1,2}[\s,–—.:-]+\d{1,4}|(?:ep(?:isodio)?|cap(?:[ií]tulo)?)\b[\s,–—.:_-]*\d{1,4})/i;

  const m = base.match(new RegExp(`^(.*?)[\\s\\-–—\\[(]*\\b` + epPattern.source, 'i'));
  let name = (m ? m[1] : base).replace(/[\s\-–—:,]+$/, '').replace(/\s+/g, ' ').trim();
  // Quitar año al final entre paréntesis si existe (ej. "Breaking Bad (2008)" -> "Breaking Bad")
  name = name.replace(/\s*[\(\[]?(?:19|20)\d{2}[\)\]]?\s*$/, '').trim();
  if (!name || name.length < 2 || isGenericFileName(name) || /^(?:serie|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|video|file|input|\d+)$/i.test(name)) {
    return null;
  }
  return name;
}

/**
 * Serie que indica el caption cuando trae temporada/episodio ("LA CASA DEL DRAGÓN TEMPORADA 3 EPISODIO 1").
 * Devuelve { name, year } o null.
 */
export function captionSeriesName(rawCaption = '') {
  const cap = String(rawCaption || '');
  if (!cap.trim()) return null;
  const ep = parseEpisode(cap);
  if (!(ep?.episode > 0)) return null;
  // Solo la primera línea con texto: ahí suele ir "Serie Temporada X Episodio Y"
  const firstLine = cap.split(/\r?\n/).map(l => l.trim()).find(l => /\p{L}/u.test(l)) || cap;
  const name = seriesNameFromFile(firstLine);
  if (!name || name.length < 2 || name.length > 80 || isGenericFileName(name)) return null;
  if (normalizeMovieKey(name) === normalizeMovieKey(firstLine)) return null; // no había marcador de episodio delante
  return { name, year: extractTitleAndYear(firstLine).year || null };
}

/**
 * El nombre de archivo no trae temporada/episodio pero el caption sí trae serie y episodio:
 * el caption manda (archivos llamados "online - Movistar Plus+.mp4" con caption real).
 */
export function preferCaptionSeriesName(fileName = '', rawCaption = '') {
  const epFile = parseEpisode(fileName || '');
  if (epFile?.season > 0 || epFile?.episode > 0) return null;
  return captionSeriesName(rawCaption);
}

function movieName(file) {
  const target = cleanMultiPartBaseName(file.captionFileName || file.fileName || file.label || `video_${file.messageId}`);
  const parsed = extractTitleAndYear(target);
  if (parsed.title) return parsed.title;
  return String(target)
    .replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts)$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\b(\d{3,4}p|[248]k|bluray|brrip|webrip|web[- ]?dl|hdtv|x26[45]|h26[45]|hevc)\b.*/i, '')
    .replace(/\s+/g, ' ').trim();
}

export function normalizeMovieKey(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(castellano|latino|spa|esp|eng|dual|multi|subs?|vose|uhd|remux|hdr|dts|ac3|aac|x264|x265)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Desagrupa títulos que tengan múltiples archivos en tarjetas sueltas (1 por archivo o episodio).
 */
export function unbundleTitles(items = []) {
  if (!Array.isArray(items)) return [];
  const result = [];
  for (const t of items) {
    const files = t.archivos || [];
    if (files.length <= 1) {
      result.push(t);
      continue;
    }
    for (const f of files) {
      const rawEpName = f.captionFileName || f.fileName || '';
      const epLabel = t.tipo === 'serie'
        ? (f.label || prettyEpisodeName(rawEpName, t.nombre) || f.fileName || 'Episodio')
        : (f.label || f.fileName || t.nombre);
      result.push({
        ...t,
        id: `${t.channel?.id || t.id}:${f.messageId}`,
        nombre: epLabel,
        archivos: [f],
        metadata: (t.metadata ? { ...t.metadata, ...(f.metadata || {}) } : (f.metadata || null)),
        ultimoMensajeFecha: f.date || t.ultimoMensajeFecha || 0,
        parentTitle: t,
        isLooseFile: true,
      });
    }
  }
  return result;
}

/**
 * Agrupa una lista de títulos/archivos sueltos por serie (para episodios) y por película/TMDB.
 */
export function groupTitles(items = []) {
  if (!Array.isArray(items)) return [];
  const seriesMap = new Map();
  const movieMap = new Map();
  const others = [];

  for (const it of items) {
    const isSeries = it.tipo === 'serie';
    const isMovie = it.tipo === 'pelicula' || it.tipo === 'documental';
    const files = it.archivos && it.archivos.length > 0 ? it.archivos : [{
      messageId: it.messageId || String(it.id).split(':')[1] || 0,
      fileName: it.fileName || it.nombre,
      date: it.ultimoMensajeFecha || 0,
      channel: it.channel,
      metadata: it.metadata,
    }];

    if (isSeries) {
      const numberedMap = detectNumberedSeriesMap(files);
      const firstFile = files[0];
      const rawName = firstFile?.captionFileName || firstFile?.fileName || it.nombre;
      const sName = String(it.parentTitle?.nombre || (it.isLooseFile ? seriesNameFromFile(rawName, null, numberedMap) : null) || it.nombre || 'Serie').trim();
      const rawTmdb = it.tmdbId || it.metadata?.id || firstFile?.tmdbId || firstFile?.metadata?.id;
      const cleanName = normalizeMovieKey(sName).replace(/(?:19|20)\d{2}/g, '');
      const parsedYear = extractTitleAndYear(sName).year || extractTitleAndYear(it.nombre).year || extractTitleAndYear(it.channel?.name || '').year;
      const yearSource = it.metadata?.first_air_date || it.metadata?.date || it.yearHint || firstFile?.yearHint || parsedYear || '';
      const yearMatch = String(yearSource).match(/(?:19|20)\d{2}/);
      const seriesYear = yearMatch ? yearMatch[0] : '';

      let key = null;
      if (isExternalTitle(it)) {
        const baseKey = rawTmdb ? `tmdb:${rawTmdb}` : (cleanName ? `${cleanName}:${seriesYear}` : String(it.id));
        key = `${it.channel?.id || ''}:${baseKey}`;
      } else {
        if (it.origen?.tipo === 'dedicado') {
          // Canales dedicados de tgstorage: cada canal es una serie propia independiente.
          // NUNCA deben fusionarse entre canales distintos (ej. Alfred Hitchcock 1955 y 1985).
          key = `serie_ch_dedicado_${it.channel?.id || it.id}`;
        } else if (rawTmdb) {
          // Si tiene TMDB ID, agrupamos inequívocamente por TMDB ID
          key = `serie_tmdb_${rawTmdb}`;
        } else {
          // Si no tiene TMDB ID, agrupamos por canal + nombre limpio (sin romper por año vacío)
          key = `serie_${it.channel?.id || ''}_${cleanName || it.id}`;
        }
      }

      if (!seriesMap.has(key)) {
        seriesMap.set(key, {
          ...it,
          id: it.parentTitle?.id || it.id,
          nombre: sName,
          archivos: [...files],
        });
      } else {
        const grp = seriesMap.get(key);
        for (const f of files) {
          if (!grp.archivos.some(existing => (existing.key && existing.key === f.key) || (existing.messageId === f.messageId && existing.channelId === f.channelId))) {
            grp.archivos.push(f);
          }
        }
      }
    } else if (isMovie) {
      const firstFile = files[0];
      const rawTmdb = it.tmdbId || it.metadata?.id || firstFile?.tmdbId || firstFile?.metadata?.id;
      const baseName = it.parentTitle?.nombre || it.nombre;
      const key = rawTmdb ? `tmdb_${rawTmdb}` : `${it.channel?.id || ''}:${normalizeMovieKey(baseName)}`;
      if (!movieMap.has(key)) {
        movieMap.set(key, {
          ...it,
          id: it.parentTitle?.id || it.id,
          nombre: baseName,
          archivos: [...files],
        });
      } else {
        const grp = movieMap.get(key);
        for (const f of files) {
          if (!grp.archivos.some(existing => existing.messageId === f.messageId)) {
            grp.archivos.push(f);
          }
        }
        if (!grp.metadata && it.metadata) grp.metadata = it.metadata;
        if (!grp.tmdbId && (rawTmdb || it.tmdbId)) grp.tmdbId = rawTmdb || it.tmdbId;
      }
    } else {
      others.push(it);
    }
  }

  // Ordenar episodios dentro de cada serie
  for (const s of seriesMap.values()) {
    s.archivos.sort((a, b) => (a.season - b.season) || (a.episode - b.episode) || (a.date - b.date));
  }
  // Ordenar archivos de versiones de película por tamaño
  for (const m of movieMap.values()) {
    m.archivos.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  }

  return applySeriesMoves([...seriesMap.values(), ...movieMap.values(), ...others]);
}

/**
 * Agrupa películas con el mismo ID de TMDB en una sola ficha de biblioteca,
 * consolidando todas sus versiones de vídeo en el array `archivos`.
 */
export function mergeMoviesByTmdb(titles) {
  if (!Array.isArray(titles)) return [];
  const result = [];
  const movieTmdbMap = new Map(); // tmdbId -> index in result
  const seriesTmdbMap = new Map(); // tmdbId -> index in result
  const seriesNameMap = new Map(); // cleanBaseName -> array of indices in result

  for (const t of titles) {
    // Los títulos de canales externos se preservan de forma independiente para que
    // el usuario siempre pueda encontrarlos y revisarlos en la cuadrícula de su canal ("+")
    if (isExternalTitle(t)) {
      result.push(t);
      continue;
    }

    if (t.tipo === 'serie') {
      // 1. Canales dedicados de tgstorage: cada canal es una serie propia e independiente.
      // NUNCA deben fusionarse entre sí (ej. remakes o series de distintos años con nombres similares como Hitchcock 1955 y 1985).
      if (t.origen?.tipo === 'dedicado') {
        result.push(t);
        continue;
      }

      const rawTmdb = t.metadata?.id || t.tmdbId || t.archivos?.find(f => f.tmdbId)?.tmdbId;
      const sTitle = t.nombre || t.metadata?.name || t.metadata?.title || '';
      const cleanName = normalizeMovieKey(sTitle);
      const yearSource = t.metadata?.first_air_date || t.metadata?.date || t.yearHint || '';
      const yearMatch = String(yearSource).match(/(?:19|20)\d{2}/);
      const yearStr = yearMatch ? yearMatch[0] : '';

      let matchIdx = -1;
      const tmdbKey = rawTmdb ? String(rawTmdb).trim() : null;

      // 1. Prioridad: TMDB ID idéntico (identificación unívoca)
      if (tmdbKey && seriesTmdbMap.has(tmdbKey)) {
        matchIdx = seriesTmdbMap.get(tmdbKey);
      } else if (cleanName) {
        // 2. Coincidencia por nombre limpio (con o sin año)
        if (yearStr && seriesNameMap.has(`${cleanName}:${yearStr}`)) {
          matchIdx = seriesNameMap.get(`${cleanName}:${yearStr}`);
        } else if (seriesNameMap.has(cleanName)) {
          matchIdx = seriesNameMap.get(cleanName);
        }
      }

      if (matchIdx < 0) {
        const newIdx = result.length;
        if (tmdbKey) seriesTmdbMap.set(tmdbKey, newIdx);
        if (cleanName) {
          if (yearStr) seriesNameMap.set(`${cleanName}:${yearStr}`, newIdx);
          seriesNameMap.set(cleanName, newIdx);
        }
        result.push(t);
      } else {
        const existing = result[matchIdx];
        const existingKeys = new Set((existing.archivos || []).map(f => f.key || `${f.channelId || f.channel?.id}:${f.messageId}`));
        for (const f of (t.archivos || [])) {
          const fKey = f.key || `${f.channelId || f.channel?.id}:${f.messageId}`;
          if (!existingKeys.has(fKey)) {
            existing.archivos.push(f);
            existingKeys.add(fKey);
          }
        }
        existing.ultimoMensajeFecha = Math.max(existing.ultimoMensajeFecha || 0, t.ultimoMensajeFecha || 0);
        if (!existing.metadata || (!existing.metadata.poster && t.metadata?.poster) || (existing.metadata.fromCaption && !t.metadata?.fromCaption)) {
          existing.metadata = { ...(existing.metadata || {}), ...(t.metadata || {}) }; if (t.metadata && !t.metadata.fromCaption) delete existing.metadata.fromCaption;
        }
        if (!existing.tmdbId && (rawTmdb || t.tmdbId)) {
          existing.tmdbId = rawTmdb || t.tmdbId;
        }
        const effectiveTmdb = existing.metadata?.id || existing.tmdbId;
        if (effectiveTmdb) {
          seriesTmdbMap.set(String(effectiveTmdb).trim(), matchIdx);
        }
        sortFiles(existing.archivos, 'serie');
      }
      continue;
    }

    if (t.tipo !== 'pelicula' || t.isSaga) {
      result.push(t);
      continue;
    }

    // Los títulos de canales externos se preservan de forma independiente para que
    // el usuario siempre pueda encontrarlos y revisarlos en la cuadrícula de su canal ("+")
    // aunque la misma película exista en otros canales.
    if (isExternalTitle(t)) {
      result.push(t);
      continue;
    }

    const rawTmdbId = t.metadata?.id || t.tmdbId;
    if (!rawTmdbId) {
      result.push(t);
      continue;
    }

    const tmdbKey = String(rawTmdbId);
    if (!movieTmdbMap.has(tmdbKey)) {
      movieTmdbMap.set(tmdbKey, result.length);
      result.push(t);
    } else {
      const existing = result[movieTmdbMap.get(tmdbKey)];
      const existingKeys = new Set(existing.archivos.map(f => f.key));
      for (const f of t.archivos) {
        if (!existingKeys.has(f.key)) {
          existing.archivos.push(f);
          existingKeys.add(f.key);
        }
      }
      existing.ultimoMensajeFecha = Math.max(existing.ultimoMensajeFecha || 0, t.ultimoMensajeFecha || 0);
      if (!existing.metadata || (!existing.metadata.poster && t.metadata?.poster) || (existing.metadata.fromCaption && !t.metadata?.fromCaption)) {
        existing.metadata = { ...(existing.metadata || {}), ...(t.metadata || {}) }; if (t.metadata && !t.metadata.fromCaption) delete existing.metadata.fromCaption;
      } else if (existing.metadata && t.metadata?.collection && !existing.metadata.collection) {
        existing.metadata.collection = t.metadata.collection;
      }
      if (!existing.tmdbId && tmdbKey) existing.tmdbId = tmdbKey;
      sortFiles(existing.archivos, 'pelicula');
    }
  }

  return applySeriesMoves(result);
}

/**
 * Detecta películas que pertenecen a una saga/colección (vía metadata TMDB)
 * y, si hay al menos 2 películas de la misma saga en la biblioteca,
 * genera/actualiza la ficha agrupada de Colección con grupo "Sagas",
 * asegurando que aparezca en "Películas · Sagas" y en la pestaña "Colecciones",
 * mientras las películas individuales continúan existiendo de forma suelta en "Películas" y "Novedades".
 */
export function attachAutoCollections(titles) {
  if (!Array.isArray(titles)) return [];

  // Excluir colecciones virtuales previas para recalcularlas limpiamente
  const baseTitles = titles.filter(t => !t.isVirtualSaga);
  // Quitar los archivos que una pasada anterior añadió a sagas físicas (se recalculan abajo)
  for (const t of baseTitles) {
    if (t.isSaga && Array.isArray(t.archivos) && t.archivos.some(f => f._extraCollection)) {
      t.archivos = t.archivos.filter(f => !f._extraCollection);
    }
  }
  const standaloneMovies = baseTitles.filter(t => t.tipo === 'pelicula' && !t.isSaga);

  // Mapear colecciones de TMDB por su ID
  const colMap = new Map(); // colId -> { collection, movies: [] }
  for (const m of standaloneMovies) {
    const col = m.metadata?.collection || (m.metadata?.belongs_to_collection ? {
      id: m.metadata.belongs_to_collection.id,
      name: m.metadata.belongs_to_collection.name,
      poster: m.metadata.belongs_to_collection.poster || null,
      backdrop: m.metadata.belongs_to_collection.backdrop || null,
    } : null);

    if (col && col.id) {
      const key = String(col.id);
      if (!colMap.has(key)) {
        colMap.set(key, { collection: col, movies: [] });
      }
      colMap.get(key).movies.push(m);
    }
  }

  const result = [...baseTitles];

  for (const [colId, { collection, movies }] of colMap.entries()) {
    // Si pertenecen a una saga y hay otra de su saga (mínimo 2 películas distintas)
    const distinctMovies = new Map();
    for (const m of movies) {
      const mId = String(m.metadata?.id || m.tmdbId || m.nombre);
      if (!distinctMovies.has(mId)) distinctMovies.set(mId, m);
    }
    if (distinctMovies.size < 2) continue;

    // Comprobar si ya existe una saga física (por canal) que cubra esta colección
    // También cuenta como la misma saga el canal de saga del que salen estas películas: si el canal
    // quedó identificado con otra cosa (p. ej. como la película «RoboCop 3» en vez de la colección),
    // antes se creaba una segunda colección automática con los mismos archivos.
    const movieChannels = new Set(movies.map(m => String(m.channel?.id || m.sagaChannelId || '')).filter(Boolean));
    const existingSaga = baseTitles.find(t => t.isSaga && !t.isVirtualSaga && (
      String(t.tmdbId) === String(colId) ||
      String(t.metadata?.id) === String(colId) ||
      (t.nombre && collection.name && normalizeMovieKey(t.nombre) === normalizeMovieKey(collection.name))
    )) || baseTitles.find(t => t.isSaga && !t.isVirtualSaga && !isExternalTitle(t) &&
      t.metadata?.type !== 'collection' && movieChannels.has(String(t.channel?.id || t.id)));

    if (!existingSaga) {
      const allFiles = [];
      const seenFiles = new Set();
      for (const m of movies) {
        for (const f of (m.archivos || [])) {
          if (!seenFiles.has(f.key)) {
            seenFiles.add(f.key);
            allFiles.push({
              ...f,
              sagaName: m.metadata?.name || m.nombre || f.label,
              metadata: m.metadata || f.metadata,
              tmdbId: m.metadata?.id || f.tmdbId || m.tmdbId || null,
            });
          }
        }
      }

      const sagaTitle = {
        id: `collection_${colId}`,
        tipo: 'pelicula',
        isSaga: true,
        isVirtualSaga: true,
        grupo: 'Sagas',
        nombre: collection.name || `Colección ${movies[0].nombre}`,
        channel: movies[0].channel,
        origen: { tipo: 'auto_collection', collectionId: colId },
        archivos: allFiles,
        ultimoMensajeFecha: Math.max(...movies.map(m => m.ultimoMensajeFecha || 0)),
        tmdbId: String(colId),
        metadata: {
          id: Number(colId),
          type: 'collection',
          name: collection.name,
          poster: collection.poster || null,
          backdrop: collection.backdrop || null,
          rating: (() => {
            const v = movies.map(m => Number(m.metadata?.imdbRating ?? m.metadata?.rating)).filter(r => r > 0);
            return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : 0;
          })(),
          imdbRating: (() => {
            const v = movies.map(m => Number(m.metadata?.imdbRating ?? m.metadata?.rating)).filter(r => r > 0);
            return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : 0;
          })(),
        },
      };

      result.push(sagaTitle);
    } else {
      // Saga física (canal) ya existente: incluir también las películas añadidas manualmente a la
      // colección ("Añadir a colección") o detectadas por TMDB que viven fuera del canal de la saga.
      if (existingSaga.metadata && !existingSaga.metadata.rating) {
        const v = (existingSaga.archivos || []).concat(movies).map(m => Number(m.metadata?.imdbRating ?? m.metadata?.rating)).filter(r => r > 0);
        if (v.length) {
          const avg = +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1);
          existingSaga.metadata.rating = avg;
          existingSaga.metadata.imdbRating = avg;
        }
      }
      existingSaga.archivos = existingSaga.archivos || [];
      const have = new Set(existingSaga.archivos.map(f => f.key));
      for (const m of movies) {
        for (const f of (m.archivos || [])) {
          if (have.has(f.key)) continue;
          have.add(f.key);
          existingSaga.archivos.push({
            ...f,
            _extraCollection: true,
            sagaName: m.metadata?.name || m.nombre || f.label,
            metadata: m.metadata || f.metadata,
            tmdbId: m.metadata?.id || f.tmdbId || m.tmdbId || null,
          });
        }
      }
    }
  }

  // Nombres personalizados y colecciones propias (libraryCustom.js), sincronizados entre equipos
  return applyLibraryCustomizations(result);
}

export async function buildTitles(client, channels, peerOf, onProgress, cache = {}) {
  const titles = [];
  const newCache = {};
  let done = 0;

  const processChannel = async (rawChannel) => {
    try {
      // Recupera las banderas derivadas también de la caché local creada antes de esta mejora.
      const ch = { ...rawChannel };
    const parsed = parseChannelTitle(ch.title);
    if (!parsed) {
      onProgress?.(++done, channels.length);
      return;
    }
    Object.assign(ch, { name: parsed.name, group: parsed.group, category: parsed.category, macro: !!parsed.macro, isYearContainer: !!parsed.isYearContainer, isSaga: !!parsed.isSaga });
    const prev = cache[String(ch.id)] || cache[ch.id];
    let files = [];
    const prevTop = prev?.top != null ? Number(prev.top) : null;
    let curTop = ch.top != null ? Number(ch.top) : null;
    if ((curTop == null || curTop <= 0) && client) {
      try {
        const lastMsgs = await client.getMessages(peerOf(ch), { limit: 1 });
        if (lastMsgs && lastMsgs[0]?.id) curTop = Number(lastMsgs[0].id);
      } catch (_) {}
    }

    if (prev && prev.files && prev.files.length > 0) {
      if (!client || prev.title !== ch.title || (prevTop != null && curTop != null && curTop <= prevTop)) {
        // Reusar caché previa si no hay novedades conocidas: evita RPC innecesarias y elimina bloqueos por FloodWait
        files = prev.files.map(f => ({ ...f, channel: f.channel || ch }));
      } else if (curTop != null && prevTop != null && curTop > prevTop) {
        // Escaneo incremental SOLO de mensajes nuevos
        try {
          const newFiles = await scanFiles(client, peerOf(ch), ch, prevTop);
          const newKeys = new Set(newFiles.map(f => `${ch.id}:${f.messageId}`));
          const keptPrev = prev.files.filter(f => !newKeys.has(`${ch.id}:${f.messageId}`));
          files = [...newFiles, ...keptPrev].map(f => ({ ...f, channel: f.channel || ch }));
        } catch (e) {
          console.warn("[titles] escaneo incremental falló, usando caché previa:", ch.title, e);
          files = prev.files.map(f => ({ ...f, channel: f.channel || ch }));
        }
      } else {
        files = prev.files.map(f => ({ ...f, channel: f.channel || ch }));
      }
    } else if (!client) {
      files = (prev?.files || []).map(f => ({ ...f, channel: f.channel || ch }));
    } else {
      // Canal nuevo nunca antes escaneado
      try {
        files = await scanFiles(client, peerOf(ch), ch, 0);
      } catch (e) {
        console.warn("[titles] no se pudo leer canal nuevo:", ch.title, e);
        if (prev?.files) files = (prev.files || []).map(f => ({ ...f, channel: f.channel || ch }));
      }
    }
    const maxTop = Math.max(Number(ch.top) || 0, Number(prev?.top) || 0);
    newCache[String(ch.id)] = { top: maxTop, title: ch.title, files: files.map(f => ({ ...f })) };
    if (Array.isArray(prev?.gone) && prev.gone.length) newCache[String(ch.id)].gone = prev.gone.slice();

    // Filtro: NO mostrar canales vacíos en TGVideo
    if (!files || files.length === 0) {
      onProgress?.(++done, channels.length);
      return;
    }

    if (ch.isYearContainer) {
      // Un canal por año es un contenedor: agrupa múltiples versiones de la misma película en una sola ficha.
      // Solo tomamos channelYear si el nombre del canal es un año único de 4 dígitos (ej: 1988), NO si es un rango (ej: 1990-1999).
      const channelYear = /^\d{4}$/.test(String(ch.name || '').trim()) ? ch.name.trim() : null;
      const movieMap = new Map();
      for (const f of files) {
        const targetFileName = f.captionFileName || f.fileName || f.label;
        const parsedFile = extractTitleAndYear(targetFileName);
        const capCand = extractTitlesFromCaption(f.rawCaption || f.caption || '')[0];
        const isGenericName = !parsedFile.title || /^video_\d+/i.test(parsedFile.title) || /^[0-9\-_.]+(?:accion|pelicula|movie|fhd|hd|rip)?/i.test(parsedFile.title) || parsedFile.title.length < 3;
        const baseName = (isGenericName && capCand?.title) ? capCand.title : (parsedFile.title || capCand?.title || movieName(f));
        const yearHint = parsedFile.year || capCand?.year || channelYear;
        const normKey = f.tmdbId ? `tmdb_${f.tmdbId}` : `${normalizeMovieKey(baseName)}_${yearHint || ''}`;
        if (!movieMap.has(normKey)) {
          movieMap.set(normKey, {
            id: `${ch.id}:${f.messageId}`,
            nombre: baseName,
            yearHint,
            files: [f],
            tmdbId: f.tmdbId || null,
          });
        } else {
          const grp = movieMap.get(normKey);
          grp.files.push(f);
          if (!grp.tmdbId && f.tmdbId) grp.tmdbId = f.tmdbId;
          if (baseName.length < grp.nombre.length && baseName.length > 2) {
            grp.nombre = baseName;
          }
        }
      }
      const containerGroup = (YEAR_GROUP_RE.test(ch.group) ? ch.name : (ch.group || ch.name)) || 'Películas';
      for (const grp of movieMap.values()) {
        sortFiles(grp.files, 'pelicula');
        titles.push({
          id: String(grp.id), tipo: 'pelicula', isSaga: false,
          grupo: containerGroup,
          nombre: grp.nombre, yearHint: grp.yearHint,
          origen: { tipo: 'año_container', channelId: String(ch.id), messageId: grp.files[0].messageId },
          channel: ch, archivos: grp.files,
          ultimoMensajeFecha: grp.files.reduce((m, f) => Math.max(m, f.date), 0),
          tmdbId: grp.tmdbId,
        });
      }
    } else if (ch.isSaga) {
      // La saga permanece agrupada como una tarjeta única en 'Sagas'
      const sagaFiles = files.map(f => ({ ...f, sagaName: movieName(f) }));
      titles.push({
        id: String(ch.id), tipo: 'pelicula', isSaga: true, grupo: 'Sagas',
        nombre: ch.name, origen: { tipo: 'saga', channelId: String(ch.id) }, channel: ch,
        archivos: sagaFiles, ultimoMensajeFecha: files.reduce((m, f) => Math.max(m, f.date), 0),
        tmdbId: files.find(f => f.tmdbId)?.tmdbId || null,
        imdbId: files.find(f => f.imdbId)?.imdbId || null,
      });

      // Y además, cada película de la saga aparece suelta en Películas y Novedades
      const movieMap = new Map();
      for (const f of files) {
        const targetFileName = f.captionFileName || f.fileName || f.label;
        const parsedFile = extractTitleAndYear(targetFileName);
        const capCand = extractTitlesFromCaption(f.rawCaption || f.caption || '')[0];
        const isGenericName = !parsedFile.title || /^video_\d+/i.test(parsedFile.title) || /^[0-9\-_.]+(?:accion|pelicula|movie|fhd|hd|rip)?/i.test(parsedFile.title) || parsedFile.title.length < 3;
        const baseName = (isGenericName && capCand?.title) ? capCand.title : (parsedFile.title || capCand?.title || movieName(f));
        const yearHint = parsedFile.year || capCand?.year || null;
        const normKey = f.tmdbId ? `tmdb_${f.tmdbId}` : `${normalizeMovieKey(baseName)}_${yearHint || ''}`;
        if (!movieMap.has(normKey)) {
          movieMap.set(normKey, {
            id: `${ch.id}:${f.messageId}`,
            nombre: baseName,
            yearHint,
            files: [f],
            tmdbId: f.tmdbId || null,
          });
        } else {
          const grp = movieMap.get(normKey);
          grp.files.push(f);
          if (!grp.tmdbId && f.tmdbId) grp.tmdbId = f.tmdbId;
          if (baseName.length < grp.nombre.length && baseName.length > 2) {
            grp.nombre = baseName;
          }
        }
      }
      for (const grp of movieMap.values()) {
        sortFiles(grp.files, 'pelicula');
        titles.push({
          id: String(grp.id), tipo: 'pelicula', isSaga: false,
          grupo: ch.name || 'Películas',
          nombre: grp.nombre, yearHint: grp.yearHint,
          origen: { tipo: 'saga_pelicula', channelId: String(ch.id), messageId: grp.files[0].messageId },
          channel: ch, archivos: grp.files,
          ultimoMensajeFecha: grp.files.reduce((m, f) => Math.max(m, f.date), 0),
          tmdbId: grp.tmdbId,
          sagaChannelId: String(ch.id),
        });
      }
    } else if (ch.macro) {
      if (ch.category === 'Series') {
        // En canales macro de Series (ej. Clásicas::Series::tgstorage), el canal agrupa múltiples series distintas.
        // Agrupamos cada serie por su TMDB ID o por el nombre individual extraído del archivo.
        // Si no se sabe de qué serie son, los episodios van todos seguidos y se agrupan como "Serie desconocida [N]".
        const trailingSeriesMap = detectTrailingSeriesMap(files);
        const numberedSeriesMap = detectNumberedSeriesMap(files);
        const seriesTmdbMap = new Map();
        const seriesNameMap = new Map();
        const unknownGroups = [];

        let currentUnknownGroup = null;
        let unknownCounter = 0;
        let lastEpNumber = null;
        let lastSeasonNumber = null;
        let lastMsgId = null;

        const isValidSeriesCandidate = (name) => {
          if (!name || typeof name !== 'string') return false;
          const trimmed = name.trim();
          if (trimmed.length < 2) return false;
          if (isGenericFileName(trimmed)) return false;
          if (/^(?:serie|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|video|file|input|\d+)$/i.test(trimmed)) return false;
          return true;
        };

        const sortedFiles = [...files].sort((a, b) => (Number(a.messageId) || 0) - (Number(b.messageId) || 0) || ((a.date || 0) - (b.date || 0)));

        for (const f of sortedFiles) {
          const trailingInfo = getTrailingSeriesForFile(f.captionFileName || f.fileName, trailingSeriesMap);
          const numberedInfo = getNumberedSeriesForFile(f.captionFileName || f.fileName, numberedSeriesMap);
          const prefixName = seriesNameFromFile(f.captionFileName || f.fileName, trailingSeriesMap, numberedSeriesMap);
          const sectionName = (f.section && !/^(cl[aá]sicas|series|general|sin secci[oó]n)$/i.test(f.section) && f.section !== ch.group) ? f.section : null;
          const fileTmdb = f.tmdbId ? String(f.tmdbId).trim() : null;

          let sName = null;
          const capPreferred = (!trailingInfo?.candidate && !numberedInfo?.candidate)
            ? preferCaptionSeriesName(f.captionFileName || f.fileName || '', f.rawCaption || f.caption || '')
            : null;
          if (capPreferred && isValidSeriesCandidate(capPreferred.name)) {
            sName = capPreferred.name;
            if (capPreferred.year && !f.yearHint) f.yearHint = capPreferred.year;
          }
          else if (isValidSeriesCandidate(trailingInfo?.candidate)) sName = trailingInfo.candidate;
          else if (isValidSeriesCandidate(numberedInfo?.candidate)) {
            sName = numberedInfo.candidate;
            if (!f.season || f.season === 0) f.season = numberedInfo.season;
            if (!f.episode || f.episode === 0) f.episode = numberedInfo.episode;
          }
          else if (isValidSeriesCandidate(prefixName)) sName = prefixName;
          else if (isValidSeriesCandidate(sectionName)) sName = sectionName;

          // Si el nombre del archivo es genérico o no dio candidato válido, buscar en el caption
          if (!sName && (f.rawCaption || f.caption)) {
            const rawCap = f.rawCaption || f.caption;
            const capSeries = seriesNameFromFile(rawCap);
            if (isValidSeriesCandidate(capSeries)) {
              sName = capSeries;
              const capYear = extractTitleAndYear(rawCap).year;
              if (capYear && !f.yearHint) f.yearHint = capYear;
            } else {
              const capCand = extractTitlesFromCaption(rawCap)[0];
              if (isValidSeriesCandidate(capCand?.title)) {
                sName = capCand.title;
                if (capCand.year && !f.yearHint) f.yearHint = capCand.year;
              }
            }
          }

          if (fileTmdb || sName) {
            currentUnknownGroup = null;
            lastEpNumber = null;
            lastSeasonNumber = null;
            lastMsgId = null;

            const finalName = sName || `Serie TMDB ${fileTmdb}`;
            const cleanBase = normalizeMovieKey(finalName).replace(/(?:19|20)\d{2}/g, '');
            const fileYear = trailingInfo?.year || f.yearHint || extractTitleAndYear(f.captionFileName || f.fileName || f.label).year || null;

            let grp = null;
            if (fileTmdb && seriesTmdbMap.has(fileTmdb)) {
              grp = seriesTmdbMap.get(fileTmdb);
            } else if (cleanBase && seriesNameMap.has(cleanBase)) {
              grp = seriesNameMap.get(cleanBase);
            }

            if (!grp) {
              grp = {
                id: `${ch.id}#${finalName}`,
                name: finalName,
                yearHint: fileYear,
                files: [f],
                tmdbId: fileTmdb,
                imdbId: f.imdbId || null,
              };
              if (fileTmdb) seriesTmdbMap.set(fileTmdb, grp);
              if (cleanBase) seriesNameMap.set(cleanBase, grp);
            } else {
              grp.files.push(f);
              if (!grp.tmdbId && fileTmdb) {
                grp.tmdbId = fileTmdb;
                seriesTmdbMap.set(fileTmdb, grp);
              }
              if (cleanBase && !seriesNameMap.has(cleanBase)) {
                seriesNameMap.set(cleanBase, grp);
              }
              if (!grp.imdbId && f.imdbId) grp.imdbId = f.imdbId;
              if (!grp.yearHint && fileYear) grp.yearHint = fileYear;
              if (finalName.length > grp.name.length && grp.name === 'Serie') grp.name = finalName;
            }
            continue;
          }

          // Serie desconocida: van todos seguidos
          const ep = parseEpisode(f.captionFileName || f.fileName || f.label);
          const currentSeason = ep.season || 1;
          const currentEpisode = ep.episode || 0;
          const currentMsgId = Number(f.messageId) || 0;

          let startNewUnknown = false;
          if (!currentUnknownGroup) {
            startNewUnknown = true;
          } else if (currentSeason < (lastSeasonNumber || 1)) {
            startNewUnknown = true;
          } else if (currentEpisode === 1 && (lastEpNumber || 0) > 1 && currentSeason <= (lastSeasonNumber || 1)) {
            startNewUnknown = true;
          } else if (currentSeason === (lastSeasonNumber || 1) && currentEpisode > 0 && (lastEpNumber || 0) > 0 && currentEpisode < (lastEpNumber || 0)) {
            startNewUnknown = true;
          } else if (lastMsgId && (currentMsgId - lastMsgId > 150)) {
            startNewUnknown = true;
          }

          if (startNewUnknown) {
            unknownCounter++;
            const unknownName = `Serie desconocida ${unknownCounter}`;
            currentUnknownGroup = {
              id: `${ch.id}#desconocida_${unknownCounter}`,
              name: unknownName,
              yearHint: null,
              files: [f],
              tmdbId: null,
              imdbId: null,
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
          const t = makeTitle({
            id: grp.id,
            ch,
            name: grp.name,
            origen: 'macro',
            seccion: grp.name,
            files: grp.files,
          });
          if (grp.yearHint) t.yearHint = grp.yearHint;
          if (grp.tmdbId) t.tmdbId = grp.tmdbId;
          if (grp.imdbId) t.imdbId = grp.imdbId;
          if (grp.isUnknownSeries) t.isUnknownSeries = true;
          titles.push(t);
        }
      } else {
        const keyed = files.map(f => {
          if (f.section) {
            return { ...f, section: String(f.section).trim() || '(Sin sección)' };
          }
          const capCand = extractTitlesFromCaption(f.rawCaption || f.caption || '')[0];
          const parsedFile = extractTitleAndYear(f.captionFileName || f.fileName || f.label);
          const secName = capCand?.title || parsedFile.title || movieName(f);
          return { ...f, section: (secName ? secName.trim() : '(Sin sección)'), yearHint: capCand?.year || parsedFile.year };
        });
        for (const [sec, fs] of splitBySection(keyed)) {
          if (fs && fs.length > 0) {
            const parsedSec = extractTitleAndYear(sec);
            const fileYear = fs.map(f => f.yearHint || extractTitleAndYear(f.captionFileName || f.fileName || f.label).year).find(Boolean) || null;
            const titleYearHint = parsedSec.year || fileYear;
            const t = makeTitle({ id: `${ch.id}#${sec}`, ch, name: sec, origen: 'macro', seccion: sec, files: fs });
            if (titleYearHint) t.yearHint = titleYearHint;
            titles.push(t);
          }
        }
      }
    } else {
      titles.push(makeTitle({ id: ch.id, ch, name: ch.name, origen: 'dedicado', files }));
    }
    onProgress?.(++done, channels.length);
    } catch (channelErr) {
      console.warn('[titles] Error procesando canal:', rawChannel?.title, channelErr);
      onProgress?.(++done, channels.length);
    }
  };

  // Concurrencia 1 (secuencial) para canales Telegram:
  // evita saturar messages.GetHistory y elimina por completo los bloqueos por FLOOD_WAIT
  const CHANNEL_CONCURRENCY = 1;
  let nextChannelIndex = 0;
  const channelWorkers = Array.from({ length: Math.min(CHANNEL_CONCURRENCY, channels.length) }, async () => {
    while (nextChannelIndex < channels.length) {
      const rawChannel = channels[nextChannelIndex++];
      await processChannel(rawChannel);
    }
  });
  await Promise.all(channelWorkers);

  // Consolidar películas con el mismo ID de TMDB detectado previamente
  const finalTitles = applySeriesMoves(attachAutoCollections(mergeMoviesByTmdb(titles.filter(t => t.archivos && t.archivos.length > 0))));
  return { titles: finalTitles, cache: newCache };
}
