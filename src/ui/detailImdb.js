// src/ui/detailImdb.js
// Puntuación de IMDb de la ficha: si el título aún no la tiene, la busca (con su ID de IMDb o, si
// falta, pidiendo antes a TMDB los IDs externos) y avisa para repintar y guardar.
// Separado de libraryViews.js para mantener ese módulo por debajo de 1.500 líneas.
import { fetchImdbRating, fetchExternalIds } from '../metadata/tmdb.js';

/**
 * @param {object} t                       título de la ficha
 * @param {object} opts
 * @param {() => void} opts.onUpdate       repinta los datos de la ficha
 * @param {() => void} [opts.persist]      guarda los metadatos
 */
export function ensureDetailImdbRating(t, { onUpdate, persist } = {}) {
  if (!t?.metadata || t.metadata.hasImdbRating) return;
  const apply = (r) => {
    if (!(r && Number.isFinite(r) && r > 0)) return;
    t.metadata.rating = r;
    t.metadata.imdbRating = r;
    t.metadata.hasImdbRating = true;
    onUpdate?.();
    persist?.();
  };
  const imdbId = t.metadata.imdbId;
  if (imdbId) {
    fetchImdbRating(imdbId, t.tipo).then(apply).catch(() => {});
  } else if (t.metadata.id) {
    fetchExternalIds(t.tipo, t.metadata.id).then(async (ext) => {
      if (!ext?.imdb_id) return;
      t.metadata.imdbId = ext.imdb_id;
      apply(await fetchImdbRating(ext.imdb_id, t.tipo).catch(() => null));
    }).catch(() => {});
  }
}
