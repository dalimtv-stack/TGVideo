// src/metadata/tmdbPlausibility.js
// Comprobaciones para descartar identificaciones TMDB automáticas que no corresponden al archivo.
// Ej.: "LA RED PURPURA 1X2.mp4" identificado como la serie "La caza" (2019): TMDB devolvía un único
// resultado que no se parecía en nada y, como el archivo tenía número de episodio, se aceptaba
// sin comparar nombres. Luego ese TMDB ID metía el episodio dentro de la otra serie.
// Las identificaciones manuales nunca pasan por aquí.
import { extractTitleAndYear, extractTitlesFromCaption, metadataMatchesNames, isGenreOnlyLine } from './tmdb.js';
import { identifiedMediaKind } from '../library/parse.js';

const GENERIC_FILE_TITLE_RE = /^(?:video|file|document|input|stream)?[_\s]?\d+$/i;

/** Nombres con los que se puede comparar una identificación: búsqueda, nombre de la ficha y títulos del caption. */
export function titleNameCandidates(title, query) {
  const names = [query, title?.nombre];
  for (const f of (title?.archivos || []).slice(0, 5)) {
    const fileTitle = extractTitleAndYear(f.captionFileName || f.fileName || f.label || "").title;
    if (fileTitle && !GENERIC_FILE_TITLE_RE.test(fileTitle)) names.push(fileTitle);
    for (const c of extractTitlesFromCaption(f.rawCaption || f.caption || "")) names.push(c.title);
  }
  return [...new Set(names.filter(Boolean).filter(n => !/^serie\s+desconocida/i.test(String(n))))];
}

/** ¿Algún archivo se movió a mano a una serie? Entonces la agrupación es del usuario. */
function titleHasManualMoves(title) {
  return (title?.archivos || []).some(f => f && f.seriesMove);
}

function isTvMeta(meta) {
  return meta?.type === 'tv' || identifiedMediaKind(meta) === 'tv';
}

/**
 * Identificación automática sin sentido para este título:
 * - el nombre TMDB es solo un género ("Drama", "Accion", "Comedia"…), o
 * - es una SERIE y su nombre (ni el original ni los alternativos) se parece a nada del archivo/caption.
 *   Antes, si los archivos tenían número de episodio, no se comparaba el nombre.
 */
export function isImplausibleForTitle(meta, title, query) {
  if (!meta || typeof meta !== 'object') return false;
  const name = meta.name || meta.title || '';
  if (name && isGenreOnlyLine(name)) return true;
  if (!isTvMeta(meta) || titleHasManualMoves(title)) return false;
  return !metadataMatchesNames(meta, titleNameCandidates(title, query));
}

/**
 * Igual que isImplausibleForTitle, pero antes de descartar una serie por nombre consulta sus
 * títulos alternativos en TMDB (p. ej. archivos "Money Heist" → "La casa de papel").
 * Si los alternativos coinciden, los deja guardados en meta.alternativeNames para no volver a pedirlos.
 * Devuelve { implausible, changed }.
 */
export async function checkTitlePlausibility(meta, title, query, fetchAlternativeNames, signal) {
  if (!isImplausibleForTitle(meta, title, query)) return { implausible: false, changed: false };
  const name = meta?.name || meta?.title || '';
  if (name && isGenreOnlyLine(name)) return { implausible: true, changed: false };
  if (!meta?.id || Array.isArray(meta.alternativeNames) || typeof fetchAlternativeNames !== 'function') {
    return { implausible: true, changed: false };
  }
  let alt = [];
  try {
    alt = await fetchAlternativeNames('tv', meta.id, signal);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return { implausible: true, changed: false };
  }
  meta.alternativeNames = alt;
  return { implausible: isImplausibleForTitle(meta, title, query), changed: true };
}
