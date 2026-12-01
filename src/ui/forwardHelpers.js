// src/ui/forwardHelpers.js
// Utilidades puras del modal de envío a tgstorage: detección película/serie, nombres sugeridos y formato.
// Separado de forwardModal.js para mantener los módulos por debajo de 1500 líneas.
import { extractTitleAndYear } from '../metadata/tmdb.js';
import { parseCaption, parseEpisode, identifiedMediaKind } from '../library/parse.js';
import { seriesNameFromFile } from '../library/titles.js';
import { getOverride } from '../metadata/overrides.js';

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '0 B';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function isGenericSeriesName(str) {
  if (!str) return true;
  const s = String(str).trim();
  return /^(?:serie|series|video|videos|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|\d+)$/i.test(s) ||
    /^serie\s+desconocida/i.test(s) ||
    /^(?:19|20)\d{2}\s*[-–—]\s*(?:19|20)\d{2}$/.test(s) ||
    /^(?:(?:19|20)\d{2}s?|a[ñn]os\s*\d{2,4})$/i.test(s) ||
    /^(?:lote|lote\s+de\s+pel[ií]culas|lote\s+seleccionado)/i.test(s);
}

export function isGenericCategory(str) {
  if (!str) return true;
  const s = String(str).trim();
  return /^(?:series?|pel[ií]culas?|movies?|films?|video|videos|general|animaci[oó]n|anime|documentales?|infantil|cine|tgstorage|acci[oó]n|comedia|terror|horror|drama|suspense|thriller|aventuras?|ciencia\s*ficci[oó]n|sci-?fi|fantas[ií]a|crimen|familiar|misterio|b[eé]lica|b[eé]lico|western|romance|rom[aá]ntica|policial|hist[oó]rica|m[uú]sica|conciertos?|deportes?|varios|lote|lote\s+de\s+pel[ií]culas|lote\s+seleccionado)$/i.test(s) ||
    isGenericSeriesName(s);
}

export function detectSeriesName(file, allFiles = [], channel = null, pool = []) {
  const chCat = String(channel?.category || file?.channel?.category || '').toLowerCase();
  const isMovieCh = chCat.includes('película') || chCat.includes('cine') || chCat.includes('música');

  if (file?.seriesName && !isGenericSeriesName(file.seriesName)) {
    return file.seriesName.trim();
  }
  const fromFile = seriesNameFromFile(file?.captionFileName || file?.fileName || file?.filename || '');
  if (fromFile && !isGenericSeriesName(fromFile)) {
    return fromFile.trim();
  }
  for (const f of allFiles) {
    if (f === file) continue;
    if (f.seriesName && !isGenericSeriesName(f.seriesName)) return f.seriesName.trim();
    const sf = seriesNameFromFile(f.captionFileName || f.fileName || f.filename || '');
    if (sf && !isGenericSeriesName(sf)) return sf.trim();
  }
  const cap = parseCaption(file?.rawCaption || file?.caption || file?.msg?.message || '');
  if (cap.section && !isGenericCategory(cap.section)) {
    return cap.section.trim();
  }
  if (cap.fileName) {
    const fromCapFile = seriesNameFromFile(cap.fileName);
    if (fromCapFile && !isGenericSeriesName(fromCapFile)) return fromCapFile.trim();
  }
  if (!isMovieCh) {
    const chTitle = channel?.title || channel?.name || file?.channel?.title || file?.channel?.name || '';
    if (chTitle && chTitle.includes('::')) {
      const parts = chTitle.split('::').map(s => s.trim());
      const candidate = parts[0];
      if (candidate && !isGenericCategory(candidate)) {
        return candidate.replace(/\s*\((?:19|20)\d{2}\)$/, '').trim();
      }
    }
  }
  if (Array.isArray(pool) && pool.length > 0 && !isMovieCh) {
    const match = pool.find(t =>
      t.archivos?.some(f => (f.key && f.key === file.key) || (f.messageId && f.messageId === file.messageId))
    );
    if (match?.tipo === 'serie' && match?.nombre && !isGenericSeriesName(match.nombre)) {
      return match.nombre.trim();
    }
  }
  return '';
}


export function extractYear(titleData, file) {
  // 1. Metadatos TMDB explícitos (revisar metadata de titleData, file, y overrides)
  const meta = titleData?.metadata || file?.metadata || null;
  if (meta?.year) {
    const m = String(meta.year).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (meta?.date) {
    const m = String(meta.date).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (meta?.release_date || meta?.releaseDate) {
    const m = String(meta.release_date || meta.releaseDate).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (meta?.first_air_date || meta?.firstAirDate) {
    const m = String(meta.first_air_date || meta.firstAirDate).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }

  // 2. Propiedades directas year / yearHint / date
  if (titleData?.year) {
    const m = String(titleData.year).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (file?.year) {
    const m = String(file.year).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (titleData?.yearHint) {
    const m = String(titleData.yearHint).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (file?.yearHint) {
    const m = String(file.yearHint).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (titleData?.date || titleData?.release_date) {
    const m = String(titleData.date || titleData.release_date).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (file?.date || file?.release_date) {
    const m = String(file.date || file.release_date).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }

  // 3. Revisar archivos hermanos en el título si existen
  if (Array.isArray(titleData?.archivos)) {
    for (const sf of titleData.archivos) {
      if (sf.year) {
        const m = String(sf.year).match(/\b((?:19|20)\d{2})\b/);
        if (m) return m[1];
      }
      if (sf.yearHint) {
        const m = String(sf.yearHint).match(/\b((?:19|20)\d{2})\b/);
        if (m) return m[1];
      }
      if (sf.metadata?.date || sf.metadata?.year) {
        const m = String(sf.metadata.year || sf.metadata.date).match(/\b((?:19|20)\d{2})\b/);
        if (m) return m[1];
      }
    }
  }

  // 4. Extracción desde caption y nombres de archivo de Telegram
  const cap = parseCaption(file?.rawCaption || file?.caption || '');
  if (cap.fileName) {
    const parsedCap = extractTitleAndYear(cap.fileName);
    if (parsedCap.year) return String(parsedCap.year);
  }

  const candidate = file?.captionFileName || file?.fileName || file?.rawFileName || file?.label || titleData?.nombre || '';
  const parsedCandidate = extractTitleAndYear(candidate);
  if (parsedCandidate.year) return String(parsedCandidate.year);

  const raw = `${titleData?.nombre || ''} ${file?.fileName || ''} ${file?.captionFileName || ''} ${file?.rawFileName || ''} ${file?.rawCaption || ''} ${file?.caption || ''} ${file?.label || ''} ${file?.synopsis || ''}`;

  const mBracket = raw.match(/[\[\(]((?:19|20)\d{2})[\]\)]/);
  if (mBracket) return mBracket[1];

  const mYearTag = raw.match(/(?:AÑO|YEAR)\s*(\d{4})/i);
  if (mYearTag) return mYearTag[1];

  const mWord = raw.match(/\b((?:19\d{2}|20[0-3]\d))\b/);
  if (mWord) return mWord[1];

  return null;
}

// Solo patrones reales de episodio (1x02, S01E02, Episodio 2...). Un número suelto en el
// nombre ("Apollo 13", "300", "Rocky 2") NO convierte una película en episodio.
export function parseEpisodeHelper(name = '') {
  const ep = parseEpisode(name);
  if (ep.season > 0 || ep.episode > 0) return ep;
  return { season: 0, episode: 0 };
}

/**
 * Tipo ya identificado ('movie' | 'tv' | null) a partir de overrides manuales, metadatos TMDB
 * (no los leídos del caption sin tipo) o del caption "Tipo:". Lo identificado manda siempre.
 */
export function knownKindOf(title, file) {
  if (file?.identifiedAsMovie || file?.mediaType === 'movie') return 'movie';
  if (file?.mediaType === 'tv') return 'tv';
  const fileOv = file?.key ? getOverride(file.key) : null;
  const titleOv = title?.id ? getOverride(title.id) : null;
  const fromOv = identifiedMediaKind(fileOv) || identifiedMediaKind(titleOv);
  if (fromOv) return fromOv;
  const meta = title?.metadata;
  if (meta && (!meta.fromCaption || meta.type)) {
    const k = identifiedMediaKind(meta);
    if (k) return k;
  }
  if (title?.tipo === 'pelicula' || title?.tipo === 'documental' || title?.isCollection || title?.isSaga) return 'movie';
  return null;
}

export function isSeriesTitle(titleData, file) {
  const known = knownKindOf(titleData, file);
  if (known === 'movie') return false;
  if (known === 'tv') return true;
  if (titleData?.tipo === 'serie') return true;
  if (file?.season || file?.episode) return true;
  const origName = file?.fileName || file?.captionFileName || file?.label || '';
  const parsed = parseEpisodeHelper(origName);
  return parsed.season > 0 || parsed.episode > 0;
}

export function formatSuggestedFileName(file, titleData) {
  const origName = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mp4`;
  const extMatch = origName.match(/\.([a-zA-Z0-9]{2,5})$/);
  const ext = extMatch ? `.${extMatch[1]}` : '.mp4';
  const cleanBase = origName.replace(/\.([a-zA-Z0-9]{2,5})$/, '').trim();

  const isMovieExplicit = titleData?.tipo === 'pelicula' || titleData?.tipo === 'documental';
  const isSerieExplicit = titleData?.tipo === 'serie';

  const fileSeason = Number(file.season) || 0;
  const fileEpisode = Number(file.episode) || 0;
  const parsedEp = parseEpisodeHelper(origName);
  const hasEp = (fileSeason > 0 || fileEpisode > 0) || (parsedEp.season > 0 || parsedEp.episode > 0);

  const isSerie = isSerieExplicit || (!isMovieExplicit && hasEp);

  if (isSerie) {
    let sName = titleData?.metadata?.name || titleData?.metadata?.title || titleData?.nombre || file?.seriesName;
    if (!sName || isGenericSeriesName(sName)) {
      const fromOrig = seriesNameFromFile(file?.captionFileName || file?.fileName || file?.filename || cleanBase);
      if (fromOrig && !isGenericSeriesName(fromOrig)) sName = fromOrig;
      else if (file?.section && !isGenericCategory(file.section)) sName = file.section;
    }
    sName = (sName && !isGenericSeriesName(sName)) ? sName.trim() : cleanBase;
    const season = fileSeason > 0 ? fileSeason : (parsedEp.season > 0 ? parsedEp.season : 1);
    const episode = fileEpisode > 0 ? fileEpisode : (parsedEp.episode > 0 ? parsedEp.episode : 1);
    const epStr = String(episode).padStart(2, '0');
    return `${sName} - ${season}x${epStr}${ext}`;
  }

  // Película: determinar nombre canónico y año
  const meta = titleData?.metadata || file?.metadata || null;
  const metaTitle = meta?.title || meta?.name || null;

  const candidateName = file?.captionFileName || file?.fileName || file?.label || titleData?.nombre || cleanBase;
  const parsedCandidate = extractTitleAndYear(candidateName);
  let year = extractYear(titleData, file) || parsedCandidate.year;

  // Si el archivo de origen tiene un nombre genérico (tipo "video23", "video_100") pero el caption o metadata tiene el nombre real
  const isGenericOrig = /^(?:video|vid|mov|clip|stream|track|input|file|doc|document)?[_\-\s]*\d+$/i.test(cleanBase) ||
    /^(?:video|input|file|document)$/i.test(cleanBase) ||
    /^[0-9\-_.]+(?:accion|pelicula|movie|fhd|hd|rip)?$/i.test(cleanBase);

  const cap = parseCaption(file?.rawCaption || file?.caption || '');
  const captionCandidate = cap.fileName ? cap.fileName.replace(/\.([a-zA-Z0-9]{2,5})$/, '') : (file?.rawCaption || file?.caption || '').trim().split('\n')[0].trim();
  const validCaptionCand = captionCandidate && !captionCandidate.includes(':') && captionCandidate.length >= 2 ? captionCandidate : null;

  let cleanFallback = titleData?.nombre;
  if (cleanFallback && (isGenericCategory(cleanFallback) || isGenericSeriesName(cleanFallback))) {
    cleanFallback = null;
  }
  if (cleanFallback) {
    const pFb = extractTitleAndYear(cleanFallback);
    if (pFb.title) cleanFallback = pFb.title;
    if (!year && pFb.year) year = pFb.year;
  }
  if (cleanFallback && (isGenericOrig || /^(?:video[_\-\s]*\d+|\d+)$/i.test(cleanFallback.replace(/\.([a-zA-Z0-9]{2,5})$/, '').trim()))) {
    cleanFallback = validCaptionCand || null;
  }

  let mName = metaTitle || parsedCandidate.title || (isGenericOrig && validCaptionCand ? validCaptionCand : null) || cleanFallback || cleanBase;

  // Limpiar extensiones residuales
  mName = mName.replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts)$/i, '').trim();

  if (year) {
    const escYear = String(year).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Limpiar el año existente en cualquier parte para evitar duplicados como "Batman (1992) (1992)"
    const cleaned = mName
      .replace(new RegExp(`\\s*[\\(\\[]?${escYear}[\\)\\]]?\\s*$`, 'i'), '')
      .replace(new RegExp(`\\b${escYear}\\b`, 'g'), ' ')
      .replace(/\s*[\[\(]?(?:19|20)\d{2}[\]\)]?\s*$/i, '')
      .replace(/\s*AÑO\s*\d{4}/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      mName = cleaned;
    }
    return `${mName} (${year})${ext}`;
  } else {
    // Si ya trae año entre paréntesis en el propio nombre, normalizar formato
    const matchYear = mName.match(/[\[\(]((?:19\d{2}|20[0-3]\d))[\]\)]/) || mName.match(/\b((?:19\d{2}|20[0-3]\d))\b/);
    if (matchYear) {
      const y = matchYear[1];
      const escY = String(y).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const cleaned = mName
        .replace(new RegExp(`\\s*[\\(\\[]?${escY}[\\)\\]]?\\s*$`, 'i'), '')
        .replace(new RegExp(`\\b${escY}\\b`, 'g'), ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) mName = cleaned;
      return `${mName} (${y})${ext}`;
    }
  }
  return `${mName}${ext}`;
}
