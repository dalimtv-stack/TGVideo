// src/library/parse.js
// Parseo de nombres de archivo y captions (sin TMDB todavía)
const VIDEO_EXT = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts)$/i;

export function getFileName(msg) {
  const doc = msg?.document || msg?.media?.document;
  const attr = doc?.attributes?.find(a => a.className === 'DocumentAttributeFilename');
  return attr?.fileName || '';
}

/** Detecta si un nombre de archivo corresponde a un trozo o parte de vídeo (.parte0001, .part01, etc.) */
export function isMultiPartChunkFileName(name = '') {
  return /\.(?:parte|part)\d+$/i.test(String(name).trim());
}

/** Detecta si un archivo corresponde al manifiesto maestro JSON de un vídeo fragmentado */
export function isMultiPartMasterFileName(name = '') {
  return /\.tgv\.json$/i.test(String(name).trim());
}

/** Obtiene el nombre real base del vídeo eliminando extensiones de fragmento o manifiesto (.tgv.json / .parte0001) */
export function cleanMultiPartBaseName(name = '') {
  return String(name || '')
    .trim()
    .replace(/\.tgv\.json$/i, '')
    .replace(/\.(?:parte|part)\d+$/i, '');
}

export function isVideoMessage(msg) {
  const doc = msg?.document || msg?.media?.document;
  if (!doc) return false;
  const fileName = getFileName(msg);
  // Excluir partes individuales para no llenar la biblioteca de duplicados
  if (isMultiPartChunkFileName(fileName)) return false;
  // Reconocer el archivo maestro JSON como vídeo reproducible
  if (isMultiPartMasterFileName(fileName)) return true;
  // O si el caption o el mensaje indica que es un vídeo multiparte o manifiesto
  const text = msg.message || '';
  if (/(?:^|\n)\s*(?:Partes|Parts)\s*:\s*\d+/i.test(text)) return true;
  if (/(?:^|\n)\s*(?:Nombre de archivo|Filename)\s*:\s*.*?\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts)/i.test(text)) return true;
  if (String(doc.mimeType || '').startsWith('video/')) return true;
  return VIDEO_EXT.test(fileName);
}

/**
 * Normaliza un tipo de contenido ("Película", "movie", "tv", "serie", "collection"...) a 'movie' | 'tv' | null.
 * Las colecciones/sagas cuentan como 'movie' porque sus archivos son películas.
 */
export function mediaKindFromValue(value) {
  const t = String(value || '').trim().toLowerCase();
  if (!t) return null;
  if (/^(?:pel[ií]cula|pelicula|movie|film|colecci[oó]n|collection|saga|documental)s?$/.test(t)) return 'movie';
  if (/^(?:serie|series|tv|show|tvshow|tv show)$/.test(t)) return 'tv';
  return null;
}

/**
 * Tipo identificado de un título a partir de sus metadatos (override manual, TMDB o caption).
 * Devuelve 'movie' | 'tv' | null. Solo usa datos de identificación, nunca el nombre del archivo.
 */
export function identifiedMediaKind(meta) {
  if (!meta || typeof meta !== 'object') return null;
  return mediaKindFromValue(meta.type) || mediaKindFromValue(meta.media_type) || mediaKindFromValue(meta.mediaType) || null;
}

/** ID TMDB válido de un caption ("1562", "movie:1562", "tv/1399" o enlace themoviedb.org); notas y basura → null. */
export function captionTmdbIdValue(value) {
  const str = String(value ?? '').trim();
  if (!str) return null;
  const url = str.match(/themoviedb\.org\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?(tv|movie|collection)\/(\d+)/i);
  if (url) return str;
  const plain = str.match(/^(?:(?:tv|movie|collection)\s*[:/]\s*)?(\d{1,9})$/i);
  return plain && Number(plain[1]) > 0 ? str : null;
}

export function parseCaption(text = '') {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*([^:]+):\s*(.+)$/);
    if (!m) continue;
    const k = m[1].trim().toLowerCase();
    const v = m[2].trim();
    if (k === 'sección' || k === 'seccion') out.section = v;
    else if (k === 'temporada' || k === 'season') { const n = Number(v); if (Number.isInteger(n) && n >= 0) out.season = n; }
    else if (k === 'episodio' || k === 'episode' || k === 'número de episodio' || k === 'numero de episodio') { const n = Number(v); if (Number.isInteger(n) && n >= 0) out.episode = n; }
    else if (
      k === 'título de episodio' || k === 'titulo de episodio' ||
      k === 'título del episodio' || k === 'titulo del episodio' ||
      k === 'nombre del episodio' || k === 'nombre de episodio' ||
      k === 'episodio título' || k === 'episodio titulo'
    ) {
      out.episodeTitle = v;
    }
    else if (k === 'parte') {
      // Vídeos deportivos: "Parte: 1ª parte" / "Resumen" (no confundir con "Partes:" de la subida por partes)
      out.part = v;
      if (!out.episodeTitle) out.episodeTitle = v;
    }
    else if (k === 'título' || k === 'titulo') {
      out.title = v;
      if (!out.episodeTitle) out.episodeTitle = v;
    }
    else if (k === 'nombre de archivo' || k === 'nombre del archivo' || k === 'nombre archivo' || k === 'filename') out.fileName = v;
    else if (k === 'id tmdb' || k === 'tmdb id' || k === 'tmdb') {
      // "TMDB: 7,0/10" o "TMDB: -/10" es una NOTA, no un ID: antes agrupaba todas las
      // películas con la misma nota bajo un único "tmdb_7,0/10".
      const id = captionTmdbIdValue(v);
      if (id) out.tmdbId = id;
    }
    else if (k === 'tipo' || k === 'tipo tmdb' || k === 'type' || k === 'media type') {
      const kind = mediaKindFromValue(v);
      if (kind) out.mediaType = kind;
    }
    else if (k === 'id imdb' || k === 'imdb id' || k === 'imdb') {
      const im = String(v).match(/\btt\d{5,}\b/i); // "IMDB: 6,5/10" es una nota
      if (im) out.imdbId = im[0].toLowerCase();
    }
    else if (k === 'director') out.director = v;
    else if (k === 'guionista' || k === 'guion') out.writer = v;
    else if (k === 'casting' || k === 'reparto') out.cast = v;
    else if (k === 'puntuación' || k === 'puntuacion') out.rating = v;
    else if (k === 'edad') out.ageRating = v;
    else if (k === 'sinopsis') out.synopsis = v;
    else if (k === 'partes' || k === 'parts') {
      out.partIds = v.split(/[,;\s]+/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
      out.isMultiPart = true;
    }
    else if (k === 'tamaño total' || k === 'tamano total' || k === 'total size' || k === 'tamaño' || k === 'tamano') {
      const num = Number(v.replace(/[^\d]/g, ''));
      if (num > 0) out.totalSize = num;
    }
    else if (k === 'duración' || k === 'duracion' || k === 'duration') {
      const num = Number(v.replace(/[^\d]/g, ''));
      if (num > 0) out.duration = num;
    }
  }
  return out;
}

export function isGenericEpisodeTitle(title) {
  if (!title) return true;
  const t = String(title).trim();
  return /^(?:episodio|cap[ií]tulo|ep|episode|chapter)\s*\d*$/i.test(t);
}

export function isSeriesSynopsis(syn = "", seriesOverview = "") {
  if (!syn) return false;
  const s = String(syn).trim().toLowerCase().replace(/[….]+$/, "");
  if (!s) return false;
  if (/^serie de tv\b/i.test(s) || /^\d+\s*temporadas?\b/i.test(s) || /^temporada\s+\d+\s+de\s+/i.test(s)) return true;
  if (seriesOverview) {
    const o = String(seriesOverview).trim().toLowerCase();
    if (o === s) return true;
    if (s.length >= 20 && o.startsWith(s)) return true;
    if (o.length >= 20 && s.startsWith(o.slice(0, Math.min(o.length, 50)))) return true;
  }
  return false;
}

export function buildStandardCaption({
  fileName,
  season,
  episode,
  episodeTitle,
  section,
  mediaType = null,
  tmdbId,
  imdbId,
  director,
  writer,
  cast,
  rating,
  ageRating,
  synopsis = '',
  isMultiPart = false,
  partIds = null,
  totalSize = null,
  duration = null,
}) {
  const lines = [];
  if (fileName) lines.push(`Nombre de archivo: ${cleanMultiPartBaseName(fileName)}`);
  if (Number.isInteger(Number(season)) && season !== null && season !== undefined) lines.push(`Temporada: ${Number(season)}`);
  if (Number.isInteger(Number(episode)) && episode !== null && episode !== undefined) lines.push(`Episodio: ${Number(episode)}`);
  const cleanEpTitle = String(episodeTitle || "").trim();
  if (cleanEpTitle && !isGenericEpisodeTitle(cleanEpTitle)) lines.push(`Título de episodio: ${cleanEpTitle}`);
  if (section) lines.push(`Sección: ${section}`);
  const kind = mediaKindFromValue(mediaType);
  if (kind === 'movie') lines.push('Tipo: Película');
  else if (kind === 'tv') lines.push('Tipo: Serie');
  if (tmdbId) lines.push(`ID TMDB: ${tmdbId}`);
  if (imdbId) lines.push(`ID IMDB: ${imdbId}`);
  if (director) lines.push(`Director: ${director}`);
  if (writer) lines.push(`Guionista: ${writer}`);
  if (cast) lines.push(`Casting: ${cast}`);
  if (rating) lines.push(`Puntuación: ${rating}`);
  if (ageRating) lines.push(`Edad: ${ageRating}`);
  if (isMultiPart && Array.isArray(partIds) && partIds.length > 0) {
    lines.push(`Partes: ${partIds.join(',')}`);
  }
  if (totalSize && Number(totalSize) > 0) {
    lines.push(`Tamaño: ${Number(totalSize)}`);
  }
  if (duration && Number(duration) > 0) {
    lines.push(`Duración: ${Number(duration)}`);
  }

  let base = lines.join('\n');
  if (synopsis) {
    const headerWithKey = base ? `${base}\nSinopsis: ` : 'Sinopsis: ';
    const remaining = 1024 - headerWithKey.length - 1;
    if (remaining > 30) {
      const maxSynopsis = Math.min(remaining - 1, 350);
      const trimmed = synopsis.length > maxSynopsis ? synopsis.slice(0, maxSynopsis).trim() + '…' : synopsis;
      base = `${headerWithKey}${trimmed}`;
    }
  }
  return base.slice(0, 1024);
}

/** Actualiza el número de episodio dentro del nombre, manteniendo el formato que ya use. */
export function formatEpisodeFileName(fileName = '', season = 1, episode = 1) {
  const source = String(fileName || '').trim();
  const s = Math.max(0, Number(season) || 0);
  const ep = Math.max(0, Number(episode) || 0);
  let result = source.replace(/\b(\d{1,2})(\s*x\s*)(\d{1,4})\b/i, (match, seasonPart, separator, episodePart) =>
    `${String(s).padStart(seasonPart.length, '0')}${separator}${String(ep).padStart(episodePart.length, '0')}`
  );
  if (result !== source) return result;

  result = source.replace(/\b([ST])(\d{1,2})(\s*[._ -]*[EC])(\d{1,4})\b/i, (match, prefix, seasonPart, separator, episodePart) =>
    `${prefix}${String(s).padStart(seasonPart.length, '0')}${separator}${String(ep).padStart(episodePart.length, '0')}`
  );
  if (result !== source) return result;

  const ext = source.match(/(\.[a-z0-9]{2,5})$/i)?.[1] || '';
  const base = ext ? source.slice(0, -ext.length) : source;
  return `${base}${base ? ' ' : ''}S${String(s).padStart(2, '0')}E${String(ep).padStart(2, '0')}${ext}`;
}

/**
 * S01E02, 1x02, T7 C14, T07C14, T01, E04, Temporada 3, capítulo 2,
 * Lupin T1 C01, "Episodio 3", "Cap 3", etc.
 */
export function parseEpisode(name = '') {
  const clean = String(name || '').replace(/[._\u00b7·]+/g, ' ');

  // 1. Temporada con Episodio explícito:
  let m = clean.match(/\b(?:T(?:emp(?:orada)?)?|S(?:eason)?)[\s,–—.:_-]*(\d{1,2})[\s,–—.:_-]*(?:[EC]|ep(?:isodio)?|cap(?:[ií]tulo)?|ch(?:apter)?)[\s,–—.:_-]*(\d{1,4})(?!\d)/i);
  if (m) return { season: +m[1], episode: +m[2] };

  // 2. 7x14, 07x14, 1x02, 1x105, 1×2 (signo de multiplicar, habitual en captions)
  m = clean.match(/\b(\d{1,2})\s*[x×]\s*(\d{1,4})(?!\d)/i);
  if (m) return { season: +m[1], episode: +m[2] };

  // 3. T7 - 14, Temp 7 - 14
  m = clean.match(/\b(?:T(?:emp(?:orada)?)?|S(?:eason)?)[\s,–—.:_-]*(\d{1,2})[\s,–—.:-]+(\d{1,4})(?!\d)/i);
  if (m) return { season: +m[1], episode: +m[2] };

  // 4. Solo episodio: Episodio 3, Cap 3, Capitulo 14, Ep 59, C04, C 07, Ch 2
  m = clean.match(/\b(?:ep(?:isodio)?|cap(?:[ií]tulo)?|[Cc])[\s,–—.:_-]*(\d{1,4})(?!\d)/i);
  if (m) return { season: 1, episode: +m[1] };

  return { season: 0, episode: 0 };
}

export function prettyName(fileName = '') {
  return cleanMultiPartBaseName(fileName).replace(VIDEO_EXT, '').replace(/[._]+/g, ' ').trim();
}

/** Limpia la etiqueta técnica del nombre de un episodio y deja el título legible. */
export function prettyEpisodeName(fileName = '', showName = '', fallbackEp = null) {
  let label = prettyName(fileName);
  const candidates = [showName].filter(Boolean);
  for (const candidate of candidates) {
    const escaped = String(candidate).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    label = label.replace(new RegExp(`^\\s*${escaped}\\s*[-–—:]*\\s*`, 'i'), '');
    label = label.replace(new RegExp(`\\s*[-–—:]*\\s*${escaped}\\s*$`, 'i'), '');
  }
  label = label
    .replace(/^\s*(?:[ST]\s*\d{1,2}[\s,–—._-]*[EC]\s*\d{1,4}|\d{1,2}\s*[x×]\s*\d{1,4}|(?:T(?:emp(?:orada)?)?|S(?:eason)?)\s*\d{1,2}[\s,–—._-]*(?:[EC]|ep|cap(?:[ií]tulo)?|ch(?:apter)?)?\s*\d{1,4}|(?:ep(?:isodio)?|cap(?:[ií]tulo)?)\s*\d{1,4})\s*[-–—:]*\s*/i, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, (part) => /(?:2160|1080|720|480|4k|uhd|bluray|blu\s*ray|hdtv|web[- ]?dl|webrip|brrip|dual|castellano|latino|dts|ac3|x26[45]|h26[45]|hevc)/i.test(part) ? '' : part)
    .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|bluray|blu\s*ray|hdtv|web[- ]?dl|webrip|brrip|dual|castellano|latino|dts|ac3|x26[45]|h26[45]|hevc)\b.*$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s*[-–—]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Si tras quitar showName solo queda un número suelto (ej. "59" o "- 59")
  if (/^\s*[-–—:#]*\s*\d{1,4}\s*$/.test(label)) {
    const num = label.match(/\d{1,4}/)[0];
    return `Episodio ${parseInt(num, 10)}`;
  }

  if (showName && (!label || label.toLowerCase() === showName.toLowerCase())) {
    const ep = parseEpisode(fileName);
    const epNum = ep.episode > 0 ? ep.episode : fallbackEp;
    if (epNum > 0) return `Episodio ${epNum}`;
  }
  return label || prettyName(fileName);
}

const GENERIC_BLACKLIST = /^(?:cap[ií]tulo|episodio|ep|cap|parte|part|temporada|temp|season|video|pelicula|movie|serie|unknown|sin secci[oó]n)$/i;

export function normalizeSeriesKey(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(castellano|latino|spa|esp|eng|dual|multi|subs?|vose|uhd|remux|hdr|dts|ac3|aac|x264|x265)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');
}

export function cleanTrailingCandidate(trailing = '') {
  if (!trailing) return null;
  let str = String(trailing).trim();

  let year = null;
  str = str.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, (match) => {
    const ym = match.match(/\b((?:19|20)\d{2})\b/);
    if (ym) year = ym[1];
    return ' ';
  });

  if (!year) {
    const ym = str.match(/[\(\[]?\s*((?:19|20)\d{2})\s*[\)\]]?\s*$/);
    if (ym) {
      year = ym[1];
      str = str.slice(0, ym.index).trim();
    }
  }

  const qualityKw = '(?:bluray|brrip|bdrip|dvdrip|dvd|webrip|web[- ]?dl|hdtv|hdrip|microhd|remux|rip|\\d{3,4}p|[248]k|uhd|x26[45]|h26[45]|hevc|dual|multi|castellano|latino|spanish|spa|esp|sub|subs|vose|eng)';
  const qualityRe = new RegExp(`\\b${qualityKw}\\b.*$`, 'i');
  str = str.replace(qualityRe, ' ');

  str = str.replace(/[\[\]\(\)]/g, ' ');
  str = str.replace(/[._]+/g, ' ');
  str = str.replace(/[-–—:_.\s]+$/, '').replace(/^\s*[-–—:_.]+/, '').replace(/\s+/g, ' ').trim();

  const subM = str.match(/^(.+?)\s*[-–—:]\s*(?:cap[ií]tulo|episodio|ep|part|parte|\d+)/i);
  const candidate = subM ? subM[1].trim() : str;

  if (candidate.length < 2 || GENERIC_BLACKLIST.test(candidate)) return null;
  return { candidate, year };
}

export function extractTrailingSeriesCandidate(fileName = '') {
  let base = String(fileName).replace(VIDEO_EXT, '').trim();
  base = base.replace(/^\s*(?:\[[^\]]+\]|\([^)]+\)|@[A-Za-z0-9_]+)\s*/i, '');

  const m = base.match(/^\s*(?:[ST]\d{1,2}[\s,–—.:_-]*[EC]\d{1,4}|\d{1,2}\s*x\s*\d{1,4}|(?:T(?:emp(?:orada)?)?|S(?:eason)?)\b[\s,–—.:_-]*\d{1,2}[\s,–—.:_-]*(?:[EC]|ep|cap(?:[ií]tulo)?|ch(?:apter)?)?[\s,–—.:_-]*\d{1,4}|(?:ep(?:isodio)?|cap(?:[ií]tulo)?)\b[\s,–—.:_-]*\d{1,4})\s*[-–—:._]*\s*(.+)$/i);
  if (!m) return null;

  return cleanTrailingCandidate(m[1]);
}

export function detectTrailingSeriesMap(files = []) {
  if (!Array.isArray(files) || files.length === 0) return new Map();

  const counts = new Map();
  for (const f of files) {
    const name = f?.captionFileName || f?.fileName || f?.name || f?.label || '';
    const cand = extractTrailingSeriesCandidate(name);
    if (cand) {
      const norm = normalizeSeriesKey(cand.candidate);
      if (norm) {
        const existing = counts.get(norm);
        if (!existing) {
          counts.set(norm, { count: 1, candidate: cand.candidate, year: cand.year });
        } else {
          existing.count++;
          if (!existing.year && cand.year) existing.year = cand.year;
          if (cand.candidate.length > existing.candidate.length && cand.candidate.length < 50) {
            existing.candidate = cand.candidate;
          }
        }
      }
    }
  }

  const validMap = new Map();
  for (const [norm, data] of counts.entries()) {
    if (data.count >= 2) {
      validMap.set(norm, { candidate: data.candidate, year: data.year, count: data.count });
    }
  }
  return validMap;
}

export function getTrailingSeriesForFile(fileName = '', trailingMap = null) {
  if (!trailingMap || trailingMap.size === 0) return null;
  const cand = extractTrailingSeriesCandidate(fileName);
  if (!cand) return null;
  const norm = normalizeSeriesKey(cand.candidate);
  if (!norm) return null;
  const match = trailingMap.get(norm);
  if (!match) return null;
  return { candidate: match.candidate, year: match.year || cand.year || null };
}

export function extractNumberedSeriesCandidate(fileName = '') {
  let base = String(fileName).replace(VIDEO_EXT, '').trim();
  base = base.replace(/^\s*(?:\[[^\]]+\]|\([^)]+\)|@[A-Za-z0-9_]+)\s*/i, '');

  const qualityKw = '(?:bluray|brrip|bdrip|dvdrip|dvd|webrip|web[- ]?dl|hdtv|hdrip|microhd|remux|rip|\\d{3,4}p|[248]k|uhd|x26[45]|h26[45]|hevc|dual|multi|castellano|latino|spanish|spa|esp|sub|subs|vose|eng)';
  base = base.replace(new RegExp(`\\b${qualityKw}\\b.*$`, 'i'), '').trim();

  const m = base.match(/^(.+?)\s*[-–—#:]+\s*(\d{1,4})\s*$/) || base.match(/^(.+?)\s+(\d{1,4})\s*$/);
  if (!m) return null;

  const cand = m[1].replace(/[-–—:._\s]+$/, '').trim();
  const epNum = parseInt(m[2], 10);
  if (epNum <= 0) return null;
  if (m[2].length === 4 && epNum >= 1900 && epNum <= 2099) return null;
  if (!cand || cand.length < 2) return null;
  if (/^(?:video|pelicula|movie|serie|unknown|file|input|sin secci[oó]n)$/i.test(cand)) return null;

  return { candidate: cand, episode: epNum };
}

export function detectNumberedSeriesMap(files = []) {
  if (!Array.isArray(files) || files.length === 0) return new Map();

  const groups = new Map();
  for (const f of files) {
    const name = f?.captionFileName || f?.fileName || f?.name || f?.label || '';
    const cand = extractNumberedSeriesCandidate(name);
    if (cand) {
      const norm = normalizeSeriesKey(cand.candidate);
      if (norm) {
        if (!groups.has(norm)) {
          groups.set(norm, { candidate: cand.candidate, episodes: new Set([cand.episode]), count: 1 });
        } else {
          const g = groups.get(norm);
          g.count++;
          g.episodes.add(cand.episode);
          if (cand.candidate.length > g.candidate.length && cand.candidate.length < 50) {
            g.candidate = cand.candidate;
          }
        }
      }
    }
  }

  const validMap = new Map();
  for (const [norm, data] of groups.entries()) {
    if (data.count >= 2) {
      validMap.set(norm, { candidate: data.candidate, count: data.count });
    }
  }
  return validMap;
}

export function getNumberedSeriesForFile(fileName = '', numberedMap = null) {
  if (!numberedMap || numberedMap.size === 0) return null;
  const cand = extractNumberedSeriesCandidate(fileName);
  if (!cand) return null;
  const norm = normalizeSeriesKey(cand.candidate);
  if (!norm) return null;
  const match = numberedMap.get(norm);
  if (!match) return null;
  return { candidate: match.candidate, season: 1, episode: cand.episode };
}
