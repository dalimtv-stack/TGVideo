// src/library/applyOverrides.js
// Identificaciones manuales (metadata/overrides.js) aplicadas a la lista de títulos antes de pintar la
// Home: cambia la ficha de cada título y, en películas con varias versiones, separa en su propia ficha
// la versión identificada como otra película (solo esa versión). Lo mismo dentro de las sagas.
// v0.9.95: sacado de main.js (límite de 1500 líneas) sin cambiar su comportamiento.
import { getOverride, getOverrideByTmdbId } from '../metadata/overrides.js';

export function applyOverridesAndUnbundle(titles = []) {
  const unbundledTitles = [];
  for (const t of titles) {
    let ov = getOverride(t.id);
    if (!ov && t.tmdbId) ov = getOverrideByTmdbId(t.tmdbId);
    if (ov) {
      t.metadata = ov;
      t.tmdbId = ov.id || t.tmdbId;
      if (ov.isSaga || ov.isCollection || ov.type === 'collection') {
        t.isSaga = true;
        t.grupo = 'Sagas';
      }
    }
    if (t.isSaga && Array.isArray(t.archivos)) {
      for (const f of t.archivos) {
        const fileKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
        const fOv = getOverride(fileKey) || (f.tmdbId ? getOverrideByTmdbId(f.tmdbId) : null);
        if (fOv) {
          f.metadata = fOv;
          f.tmdbId = fOv.id;
          if (fOv.name) f.sagaName = fOv.name;
        }
      }
      unbundledTitles.push(t);
    } else if (t.tipo === 'pelicula' && Array.isArray(t.archivos) && t.archivos.length > 1) {
      const remainingFiles = [];
      const titleTmdbId = String(t.metadata?.id || t.tmdbId || '');
      for (const f of t.archivos) {
        const fileKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
        const fOv = getOverride(fileKey);
        if (fOv) {
          f.metadata = fOv;
          f.tmdbId = fOv.id;
          if (titleTmdbId && String(fOv.id) !== titleTmdbId) {
            unbundledTitles.push({
              id: fileKey,
              tipo: 'pelicula',
              isSaga: false,
              grupo: t.grupo || 'Películas',
              nombre: fOv.name || f.label,
              yearHint: fOv.date?.slice(0, 4) || null,
              origen: { tipo: 'año_container', channelId: String(f.channelId || t.channel?.id), messageId: f.messageId },
              channel: t.channel || f.channel,
              archivos: [f],
              ultimoMensajeFecha: f.date || t.ultimoMensajeFecha || 0,
              tmdbId: fOv.id,
              metadata: fOv,
            });
            continue;
          }
        }
        remainingFiles.push(f);
      }
      t.archivos = remainingFiles;
      if (t.archivos.length > 0) {
        unbundledTitles.push(t);
      }
    } else {
      unbundledTitles.push(t);
    }
  }
  return unbundledTitles;
}
