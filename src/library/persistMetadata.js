// src/library/persistMetadata.js
// Guarda en library_v2 (IndexedDB) las fichas de TMDB, las correcciones de episodios y la lista de
// títulos, para que el siguiente arranque sea inmediato y el índice compartido se publique.
//
// Pensado para no bloquear nunca la app (Fire TV / Android TV con poca memoria):
//  - Nunca hay dos guardados a la vez: si se pide otro mientras uno está en marcha, se hace UNO más al
//    terminar (con los datos más nuevos), no uno por cada aviso. Mientras TMDB completa fichas se
//    pedía un guardado cada 1,5 s y se solapaban.
//  - Las correcciones de episodios se guardan todas juntas (saveEpisodeOverridesBulk) y solo las que
//    cambian. Antes se llamaba a saveEpisodeOverride por CADA episodio corregido: cientos de
//    lecturas y escrituras síncronas de localStorage y cientos de copias completas de library_v2 a
//    la vez. Con una serie larga eso dejaba la app sin responder al mando (ni Atrás) hasta forzar
//    su cierre.
//  - Cada cierto número de títulos se cede el turno al navegador para que el mando siga respondiendo.
import { saveEpisodeOverridesBulk } from '../ui/externalTitlesCache.js';
import { applyCaptionJournal } from '../sync/libraryIndex.js';

const YIELD_EVERY = 150;
const yieldToUi = () => new Promise(r => setTimeout(r, 0));

/**
 * @param {object} deps
 * @param {object} deps.kv              almacén clave-valor (createKV)
 * @param {string} deps.libKey          'library_v2'
 * @param {() => Array} deps.getTitles  títulos actuales (TITLES_CACHE)
 * @param {(t) => boolean} deps.isExternalTitle
 * @param {(t) => object|null} deps.metadataForPersist
 * @param {() => void} deps.schedulePublish  publica el índice compartido
 * @returns {() => Promise<void>} persistTitlesMetadata
 */
export function createMetadataPersister({ kv, libKey, getTitles, isExternalTitle, metadataForPersist, schedulePublish }) {
  let running = null;
  let again = false;

  async function persistOnce() {
    const saved = await kv.get(libKey).catch(() => null);
    if (!saved) return;
    const titles = getTitles() || [];
    saved.metadataMap = saved.metadataMap || {};
    saved.episodeOverrides = saved.episodeOverrides || {};
    const episodeEntries = [];
    let n = 0;
    for (const t of titles) {
      if (++n % YIELD_EVERY === 0) await yieldToUi();
      // Los canales externos NO se guardan desde aquí: su copia en TITLES_CACHE puede ser antigua
      // y volvía a escribir identificaciones y episodios ya corregidos (externalChannelStore.js).
      if (isExternalTitle(t)) continue;
      if (t.tipo === 'serie' && Array.isArray(t.archivos)) {
        for (const f of t.archivos) {
          if (!f.episodeOverride) continue;
          const fKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
          const s = Number.isInteger(f.season) ? f.season : (Number(f.season) || 1);
          const ep = Number.isInteger(f.episode) ? f.episode : (Number(f.episode) || 1);
          const name = f.episodeOverride.name || null;
          saved.episodeOverrides[fKey] = { season: s, episode: ep, name };
          episodeEntries.push({ title: t, file: f, season: s, episode: ep, name });
        }
      }
      const meta = metadataForPersist(t);
      if (meta) { saved.metadataMap[t.id] = meta; if (t.tmdbId) saved.metadataMap['tmdb:' + t.tmdbId] = meta; }
      if (Array.isArray(t.archivos) && (t.isSaga || (t.tipo === 'pelicula' && t.archivos.length > 1))) {
        for (const f of t.archivos) {
          if (f.metadata) {
            const fKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
            saved.metadataMap[fKey] = metadataForPersist(f);
          }
        }
      }
    }
    if (titles.length > 0) {
      saved.titles = titles.filter(t => !isExternalTitle(t)).map(t => ({
        ...t,
        channel: t.channel ? { id: t.channel.id, name: t.channel.name, title: t.channel.title, category: t.channel.category, group: t.channel.group } : null,
      }));
    }
    await yieldToUi();
    // Este guardado solo cambia fichas y títulos: los archivos (captions) se toman de lo guardado AHORA.
    // Si se escribía la copia leída al principio, pisaba un caption editado mientras se recorrían los títulos.
    const fresh = await kv.get(libKey).catch(() => null);
    if (fresh?.cache) saved.cache = fresh.cache;
    applyCaptionJournal(saved);
    await kv.set(libKey, saved);
    if (episodeEntries.length) await saveEpisodeOverridesBulk(episodeEntries).catch(() => 0);
    schedulePublish();
  }

  return function persistTitlesMetadata() {
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        do {
          again = false;
          try { await persistOnce(); } catch (err) { console.warn('[cache] No se pudo guardar la biblioteca:', err?.message || err); }
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  };
}
