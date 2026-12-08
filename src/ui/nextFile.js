// src/ui/nextFile.js
// Decide qué se reproduce después: siguiente episodio (cruzando temporadas), siguiente
// película de la saga o siguiente versión del mismo título.
import { getSagaMovieGroups } from './home.js';

const num = (v) => (v == null || v === '' ? null : Number(v));
const seasonOf = (x) => num(x?.season ?? x?.metadata?.season);
const episodeOf = (x) => num(x?.episode ?? x?.metadata?.episode);

function nextEpisode(f, title) {
  const files = title.archivos || [];
  const curSeason = seasonOf(f);
  const curEpisode = episodeOf(f);
  const numbered = curSeason != null || curEpisode != null;
  if (!numbered) {
    const idx = files.findIndex(x => String(x.key) === String(f.key));
    return idx >= 0 && idx < files.length - 1 ? files[idx + 1] : null;
  }
  // Los especiales (temporada 0) solo se encadenan si se está viendo un especial
  const pool = files.filter(x => String(x.key) === String(f.key) || (curSeason || 0) === 0 || (seasonOf(x) || 0) > 0);
  const sorted = [...pool].sort((a, b) => (
    (seasonOf(a) ?? 0) - (seasonOf(b) ?? 0) ||
    (episodeOf(a) ?? 0) - (episodeOf(b) ?? 0) ||
    String(a.label || '').localeCompare(String(b.label || ''), 'es', { numeric: true })
  ));
  const idx = sorted.findIndex(x => String(x.key) === String(f.key));
  if (idx < 0) return null;
  // Saltar otras versiones del mismo episodio (misma temporada y número)
  return sorted.slice(idx + 1).find(x => seasonOf(x) !== curSeason || episodeOf(x) !== curEpisode) || null;
}

export function resolveNextFile(f, targetTitle, allTitles = []) {
  let nextFile = null;
  let nextTitle = targetTitle;

  if (targetTitle.isSaga) {
    const yearOf = (x) => Number(x.metadata?.date?.slice(0, 4) || x.fileName?.match(/\b(?:19|20)\d{2}\b/)?.[0] || 9999);
    const sortedSaga = [...(targetTitle.archivos || [])].sort((a, b) => (
      yearOf(a) - yearOf(b) ||
      (Number(b.size) || 0) - (Number(a.size) || 0) ||
      (a.label || '').localeCompare(b.label || '', 'es', { numeric: true })
    ));
    const curFilmId = f.metadata?.id || f.tmdbId || f.sagaName || f.label;
    nextFile = sortedSaga.find(x => {
      const xFilmId = x.metadata?.id || x.tmdbId || x.sagaName || x.label;
      if (xFilmId === curFilmId) return false;
      return yearOf(x) > yearOf(f) || (yearOf(x) === yearOf(f) && sortedSaga.indexOf(x) > sortedSaga.indexOf(f));
    }) || null;
    if (nextFile) {
      const standaloneNext = allTitles.find(x => !x.isSaga && !x.isVirtualSaga && x.archivos?.some(a => a.key === nextFile.key));
      if (standaloneNext) nextTitle = standaloneNext;
    }
    return { nextFile, nextTitle };
  }

  if (targetTitle.tipo === 'serie') {
    return { nextFile: nextEpisode(f, targetTitle), nextTitle };
  }

  // Película individual (ej. Scream 1 desde Películas, Seguir viendo o Novedades):
  // si pertenece a una saga (canal o colección TMDB) se encadena la siguiente parte.
  const sagaGroups = getSagaMovieGroups(allTitles);
  const targetGroup = sagaGroups.find(g =>
    g.movies.some(m => String(m.id) === String(targetTitle.id) || m.archivos?.some(a => a.key === f.key))
  );
  if (targetGroup && targetGroup.movies.length > 1) {
    const curIdx = targetGroup.movies.findIndex(m =>
      String(m.id) === String(targetTitle.id) || m.archivos?.some(a => a.key === f.key)
    );
    if (curIdx >= 0 && curIdx < targetGroup.movies.length - 1) {
      const nextMovie = targetGroup.movies[curIdx + 1];
      const first = nextMovie.archivos?.[0] || null;
      if (first) {
        nextTitle = nextMovie;
        nextFile = {
          ...first,
          sagaName: nextMovie.metadata?.name || nextMovie.nombre || first.label,
          titleName: nextMovie.metadata?.name || nextMovie.nombre,
        };
      }
    }
  }

  // Sin saga o última parte: siguiente versión del mismo título, si existe
  if (!nextFile) {
    const list = targetTitle.archivos || [];
    const idx = list.findIndex(x => String(x.key) === String(f.key));
    nextFile = idx >= 0 && idx < list.length - 1 ? list[idx + 1] : null;
    nextTitle = targetTitle;
  }
  return { nextFile, nextTitle };
}
