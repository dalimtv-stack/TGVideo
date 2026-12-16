// src/main.js
import { watchProgressiveLoad } from './ui/progressiveLoad.js';
import { checkForUpdate } from './core/updateCheck.js';
import { initContextMenu } from './ui/contextMenu.js';
// Suprimir alerts intrusivos de GramJS (ej. TypeNotFoundError ID 0)
if (typeof window !== 'undefined') {
  const _origAlert = window.alert;
  window.alert = function (msg, ...args) {
    const text = String(msg || '');
    if (text.includes('Missing MTProto Entity') || text.includes('TL definition')) {
      console.warn('[GramJS alert interceptado en main]:', text);
      return;
    }
    return _origAlert ? _origAlert.apply(this, [msg, ...args]) : undefined;
  };
}
let LAST_OPENED_TITLE_ID = null;
import { searchViewHtml, mountSearchView } from './ui/searchView.js';
import './style.css';
import { createTelegramClient } from './core/telegram.js';
import { createTelegramSync, getCachedProfiles } from './sync/telegramSync.js';
import { loadLibrary, restoreLocalLibraryCache, keepKnownChannels } from './library/channels.js';
import { buildTitles, scanFiles, mergeMoviesByTmdb, attachAutoCollections, needsTmdbEnrichment } from './library/titles.js';
import { initLibraryIndex, syncIndexBefore, schedulePublish, markRemovedAll, isPublishPending, applyCaptionJournal, captionEditsNeedRebuild, markCaptionEditsBuilt } from './sync/libraryIndex.js';
import { detectLibraryDelta, noteFullDialogScan } from './library/startupDelta.js';
import { initExternalIndex } from './sync/externalIndex.js';
import { initUploadRefresh, channelsForTargets } from './library/uploadRefresh.js';
import { applyRemoteProfileFields } from './sync/profileFields.js';
import { initChannelRecheck, pruneTitles } from './sync/channelRecheck.js';
import { buildHomeRows, posterColor, hasLibraryChanges, smoothUpdateHomeRows, updateHomeContinueWatching } from './ui/home.js';
import { getNewsPrefs } from './library/newsPrefs.js';
import { initDpad, setBackHandler, focusFirst, focusInRow } from './ui/dpad.js';
import { registerProfileResync } from './sync/resumeSync.js';
import { loadProgress, loadFavorites, saveFavorites, mergeFavorites, writeFullProgress, titleState, isFavorite, toggleFavorite, toggleAllWatched } from './player/progress.js';
import { playFile } from './player/player.js';
import { createKV } from './core/kv.js';
import { enrichTitles, enrichTitle, fetchSeasonEpisodes } from './metadata/tmdb.js';
import { loadPoster, prewarmPosterCache, memoryCache, cachedPosterSrc } from './metadata/posterCache.js';
import { prettyEpisodeName } from './library/parse.js';
import { showMetadataModal } from './ui/metadataModal.js';
import { pickAvatar } from './ui/avatarCarousel.js';
import { showImagePicker } from './ui/imagePickerModal.js';
import { getAutoLogo } from './metadata/autoLogo.js';
import { applyImagePrefs, restoreOriginalImage, syncImagePrefsWithRemote, metadataForPersist } from './metadata/imagePrefs.js';
import { hookConsole, isDevLogEnabled, startDevLogging } from './utils/devLogger.js';
import { groupSportsTitles } from './sports/sportsGroups.js';
import { loadGlobalConfig, globalConfigLocalReady } from './settings/global.js';
import { loadTmdbMisses, isRecentTmdbMiss, saveTmdbMisses } from './metadata/tmdbMisses.js';
import { loadOverrides, getOverride, getOverrideByTmdbId } from './metadata/overrides.js';
import { showProfileMenu, profileAvatar, applyProfileScale, modal } from './ui/settings.js';
import { showAdminView } from './ui/adminView.js';
import { renderExternalsView } from './ui/externalsView.js';
import { mountSportsSection } from './sports/sportsSection.js';
import { resolveTitleAgeRating } from './ui/ageRating.js';
import { adjacentSeason, firstUncompleted, centerSeason } from './ui/seasons.js';
import { mountCarousel, destroyCarousel } from './ui/carouselView.js';
import { createLibraryViews } from './ui/libraryViews.js';
import { getEpisodeOverride } from './ui/externalTitlesCache.js';
import { createMetadataPersister } from './library/persistMetadata.js';
import { setupTvPlatform, isAndroidApp } from './core/platform.js';
import { promptUI, promptPhoneUI, promptCodeUI, promptApiCredentialsUI } from './ui/authPrompts.js';
import { isTvSkinActive, mergeRemoteSeen } from './skins/androidtv/tvSkinPrefs.js';
import { renderTvSkin, clearTvSkinMarker, updateTvCardPoster, updateTvContinueRow } from './skins/androidtv/tvSkin.js';
import { showLibraryLoadScreen, updateLibraryLoadScreen } from './ui/libraryLoadScreen.js';
import { showStartupSplash, updateStartupSplash, hideStartupSplash, isStartupSplashVisible } from './ui/startupSplash.js';
import { beginStartupHold, whenQuiet, enrichInQuietBatches } from './core/startupGate.js';
setupTvPlatform();
const kv = createKV();
const LIB_KEY = 'library_v2';
// Pestaña "Externos" oculta temporalmente (planteamiento en revisión).
const SHOW_EXTERNALS_SECTION = true;
// Caché del procesado de títulos para cambios de pestaña rápidos (sin recalcular overrides/colecciones).
let HOME_PROCESSED = { ref: null, profileId: null };
// Títulos ya enviados a identificación TMDB en esta sesión (evita relanzar búsquedas en cada pestaña).
const TMDB_ATTEMPTED = new Set();
let BG_ENRICH = null;
const perfNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const perfLog = (msg) => console.log(`[perf] ${msg}`);
const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));
const app = document.getElementById('app');

function isTitleAllowedByProfileAge(title, profile) {
  const limit = profile?.maxAgeRating;
  if (!limit || limit === 'all' || limit === 'sin-limite') return true;
  const info = resolveTitleAgeRating(title);
  if (!info) return true;
  const label = String(info.label).toUpperCase();
  if (limit === '18') return label !== 'X';
  if (limit === '16') return label !== 'X' && label !== '18';
  if (limit === '12') return label !== 'X' && label !== '18' && label !== '16';
  if (limit === '7') return label === 'APTA' || label === '7';
  if (limit === 'APTA') return label === 'APTA';
  return true;
}

function showScreen(html) {
  app.innerHTML = html;
  window.scrollTo(0, 0);
}

function showLoading(msg = 'Cargando…') {
  showScreen(`<div class="screen center"><div class="loader"></div><p>${msg}</p></div>`);
}

function showError(msg) {
  showScreen(`<div class="screen center"><h2>Error</h2><p style="color:#f88;margin:1rem 0;">${msg}</p><button id="btn-retry" class="btn">Reintentar</button></div>`);
  document.getElementById('btn-retry')?.addEventListener('click', start);
}


// ---------- Home con biblioteca ----------
let TITLES_CACHE = null;
let HOME_RENDERED_SNAPSHOT = null;
let CHANNELS_CACHE = [];
let ACTIVE_HOME_SECTION = 'inicio';
let metadataController = null;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB';
const fmtDur = (s) => s ? `${Math.floor(s / 3600) ? Math.floor(s / 3600) + 'h ' : ''}${Math.floor(s % 3600 / 60)}min` : '';

function formatPlayButtonLabel(t, st, progress) {
  const targetFile = st?.next || t?.archivos?.[0];
  if (!targetFile) return '';
  const p = progress?.[targetFile.key];
  const isContinue = Boolean(st?.continueWatching && p && !p.is_completed);
  const isCompleted = Boolean(p?.is_completed);
  const actionPrefix = isContinue ? '▶ Continuar' : (isCompleted ? '▶ Volver a ver' : '▶ Reproducir');
  if (t.tipo === 'serie') {
    const nextFile = targetFile;
    const epNum = (nextFile.season || nextFile.episode)
      ? `T${nextFile.season || 1}·E${String(nextFile.episode || 1).padStart(2, '0')}`
      : '';
    const epName = nextFile.metadata?.name || nextFile.episodeTitle || prettyEpisodeName(nextFile.fileName || nextFile.label, t.metadata?.name || t.nombre);
    return `${actionPrefix} ${epNum ? epNum + ' - ' : ''}${epName}`;
  }
  if (t.isSaga) {
    const nextFile = targetFile;
    const filmName = nextFile.metadata?.name || nextFile.sagaName || nextFile.label;
    return `${actionPrefix} ${filmName}`;
  }
  return actionPrefix;
}

function cardHtml(t, progress) {
  const st = titleState(t, progress);
  const p = st.next && progress[st.next.key];
  const pct = p && p.duration ? Math.min(100, p.current_time / p.duration * 100) : 0;
  const displayName = t.metadata?.name || t.metadata?.title || t.nombre;
  const metaBadge = t.tipo === 'serie' ? `${t.archivos.length} ep.` : t.isSaga ? `${t.archivos.length} películas` : t.tipo === 'deporte' ? 'Deporte' : t.tipo === 'musica' ? 'Música' : t.archivos.length > 1 ? `${t.archivos.length} vers.` : 'Película';
  const posterUrl = t.metadata?.poster;
  const localPoster = posterUrl ? (cachedPosterSrc(posterUrl) || posterUrl) : '';
  return `
    <div class="lib-card" tabindex="0" data-focusable data-title="${esc(t.id)}">
      <div class="lib-card-poster ${posterUrl ? 'has-poster' : ''}" style="--pc:${posterColor(t.grupo + t.nombre)}">
        ${posterUrl ? `<img class="poster-image" src="${esc(localPoster)}" data-poster-url="${esc(posterUrl)}" alt="${esc(displayName)}" loading="lazy">` : ''}
        <span class="poster-group">${esc(t.grupo)}</span>
        <span class="poster-name">${esc(displayName)}</span>
        <span class="poster-meta">${metaBadge}</span>
        ${pct ? `<div class="poster-progress"><i style="width:${pct}%"></i></div>` : ''}
      </div>
      <div class="lib-card-name">${esc(displayName)}</div>
    </div>`;
}

// Guarda en la caché local los metadatos de todos los títulos SIN las imágenes elegidas por el perfil
// (esas viajan en image_prefs y se reaplican al cargar; así "Restaurar original" siempre funciona).
// Guardado de fichas y correcciones en library_v2: sin solapes y sin bloquear el mando (persistMetadata.js)
const persistTitlesMetadata = createMetadataPersister({
  kv, libKey: LIB_KEY, getTitles: () => TITLES_CACHE, isExternalTitle, metadataForPersist, schedulePublish,
});
const libraryViews = createLibraryViews({
  applyProfileScale, setBackHandler, getTitles: () => TITLES_CACHE, setTitles: value => { TITLES_CACHE = value; },
  loadProgress, titleState, formatPlayButtonLabel, esc, posterColor, memoryCache, showScreen, cardHtml,
  loadPoster, applyImagePrefs, getAutoLogo, fmtDur, fmtSize, enrichTitle, showImagePicker,
  restoreOriginalImage, showMetadataModal, mergeMoviesByTmdb, attachAutoCollections, playFile, fetchSeasonEpisodes,
  centerSeason, firstUncompleted, adjacentSeason, isFavorite, toggleFavorite, toggleAllWatched,
  focusFirst, showHome, app, persistMetadata: persistTitlesMetadata,
});

// Carga instantánea de la biblioteca desde IndexedDB en el arranque para navegación en 0 ms
let LOCAL_LIBRARY_PROMISE = null;
async function loadLocalLibraryCache() {
  if (TITLES_CACHE && TITLES_CACHE.length > 0) return TITLES_CACHE;
  if (LOCAL_LIBRARY_PROMISE) return LOCAL_LIBRARY_PROMISE;
  LOCAL_LIBRARY_PROMISE = (async () => {
    try {
      const res = await restoreLocalLibraryCache(kv, LIB_KEY, {
        buildTitles, getEpisodeOverride, applyOverridesAndUnbundle, attachAutoCollections, mergeMoviesByTmdb,
      });
      if (res?.titles?.length > 0) {
        TITLES_CACHE = res.titles;
        CHANNELS_CACHE = res.channels || [];
        return TITLES_CACHE;
      }
    } catch (e) {
      console.warn("[cache] Error cargando biblioteca local:", e);
    } finally {
      LOCAL_LIBRARY_PROMISE = null;
    }
    return null;
  })();
  return LOCAL_LIBRARY_PROMISE;
}

// Lee los canales y solo vuelve a escanear los que han cambiado (o todos si force)
// targets (Map canal → mensajes publicados): tras una subida/envío propio solo se leen esos mensajes nuevos.
// quickChannels (startupDelta.js): canales conocidos con su último mensaje al día, sin releer los diálogos.
async function refreshLibrary(tg, { force = false, onProgress, targets = null, quickChannels = null } = {}) {
  const client = tg.getClient();
  // En una actualización completa se invalida el caché de los canales TGStorage,
  // pero se conserva la biblioteca previa para restaurar los canales externos.
  let previousObj = await kv.get(LIB_KEY).catch(() => null);
  const extIds = new Set(((await kv.get('external_sources_v1').catch(() => [])) || []).map(e => String(e.id)));
  const quick = force ? null : quickChannels || await channelsForTargets({ client, peerOf: tg.peerOf, known: previousObj?.channels?.length ? previousObj.channels : CHANNELS_CACHE, cache: previousObj?.cache, extIds, targets });
  const channels = quick || await loadLibrary(client);
  // Si Telegram falló al listar los canales, no perder los que ya se conocían (ni sus versiones).
  if (!quick) keepKnownChannels(channels, previousObj?.channels || CHANNELS_CACHE, extIds);
  CHANNELS_CACHE = channels;
  // Lo que otros equipos ya escanearon e identificaron (índice compartido por canal en Telegram)
  if (!force && (!quick || quickChannels)) previousObj = await syncIndexBefore(previousObj, channels);
  const buildStartedAt = Math.floor(Date.now() / 1000); // captions editados aquí y no publicados: entran en las fichas
  if (!force) applyCaptionJournal(previousObj);
  if (!quick && !channels.incomplete) noteFullDialogScan(channels).catch(() => {});
  if (quick && targets) perfLog(`[bgLibrary] Actualización rápida tras publicar: ${targets.size} canal(es), sin releer diálogos.`);
  const savedObj = force ? null : previousObj;
  const saved = savedObj?.cache || {};
  const savedMeta = previousObj?.metadataMap || {};
  const savedEpisodeOverrides = previousObj?.episodeOverrides || {};
  const { titles, cache } = await buildTitles(client, channels, tg.peerOf, onProgress, saved);

  // Conservar canales externos persistidos en external_sources_v1 sin escanearlos en el arranque
  // (los títulos de canales externos se cargan bajo demanda en su pestaña dedicada sin ralentizar el inicio)
  const extSources = (await kv.get('external_sources_v1').catch(() => [])) || [];
  const combinedCache = { ...(force ? (previousObj?.cache || {}) : saved), ...cache };
  if (force) markRemovedAll(previousObj?.cache, cache); // recordar borrados para que otro equipo no los resucite
  if (savedMeta) {
    for (const t of titles) {
      if (savedMeta[t.id]) t.metadata = savedMeta[t.id]; else if (t.tmdbId && savedMeta['tmdb:' + t.tmdbId]) t.metadata = savedMeta['tmdb:' + t.tmdbId];
      if (t.tipo === 'serie' && Array.isArray(t.archivos)) {
        for (const f of t.archivos) {
          const fKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
          const override = savedEpisodeOverrides[fKey] || getEpisodeOverride(fKey) || getEpisodeOverride(f);
          if (!override) continue;
          f.season = Number(override.season) || 1;
          f.episodeOverride = override;
          if (override.name) f.metadata = { ...(f.metadata || {}), name: override.name };
          f.episodeOverride = { season: f.season, episode: f.episode };
        }
      }
      if (Array.isArray(t.archivos) && (t.isSaga || (t.tipo === 'pelicula' && t.archivos.length > 1))) {
        for (const f of t.archivos) {
          const fKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
          if (savedMeta[fKey]) {
            f.metadata = savedMeta[fKey];
            f.tmdbId = savedMeta[fKey].id;
            if (savedMeta[fKey].name && t.isSaga) f.sagaName = savedMeta[fKey].name;
          }
        }
      }
    }
  }
  const sig = channels.map(c => `${c.id}:${c.top}:${c.title}`).sort().join('|');
  const metadataMap = { ...savedMeta };
  const episodeOverrides = { ...savedEpisodeOverrides };
  for (const t of titles) {
    if (t.metadata) metadataMap[t.id] = metadataForPersist(t);
    if (t.tipo === 'serie' && Array.isArray(t.archivos)) {
      for (const f of t.archivos) {
        if (!f.episodeOverride) continue;
        const fKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
        episodeOverrides[fKey] = {
          season: Number(f.season) || 1,
          episode: Number(f.episode) || 1,
        };
      }
    }
    if (t.isSaga && Array.isArray(t.archivos)) {
      for (const f of t.archivos) {
        if (f.metadata) {
          const fKey = f.key || `${t.channel?.id || t.id}:${f.messageId}`;
          metadataMap[fKey] = f.metadata;
        }
      }
    }
  }

  // Conservar canales tgstorage y canales externos guardados
  const allChannels = [...channels];
  for (const ext of extSources) {
    const extId = String(ext.id);
    const existingRec = previousObj?.channels?.find(c => String(c.id) === extId);
    if (existingRec && !allChannels.some(c => String(c.id) === extId)) {
      allChannels.push(existingRec);
    }
  }
  const validChannelIds = new Set(allChannels.map(c => String(c.id)));
  const cleanedCache = {};
  for (const [chId, data] of Object.entries(combinedCache)) {
    if (validChannelIds.has(String(chId))) cleanedCache[chId] = data;
  }
  const titlesForCache = titles.filter(t => !isExternalTitle(t)).map(t => ({ ...t, channel: t.channel ? { id: t.channel.id, name: t.channel.name, title: t.channel.title, category: t.channel.category, group: t.channel.group } : null }));
  const libToSave = { titles: titlesForCache, cache: cleanedCache, channels: allChannels, sig, metadataMap, episodeOverrides, savedAt: Date.now() };
  applyCaptionJournal(libToSave); // ediciones hechas durante el escaneo
  await kv.set(LIB_KEY, libToSave).catch(e => console.warn('[kv]', e));
  markCaptionEditsBuilt(buildStartedAt);
  schedulePublish(20000, { authoritative: force });
  return { titles, sig };
}

function showUpdateDialog({ onQuick, onFull }) {
  const { overlay, close } = modal("Actualizar biblioteca", `
    <div style="display:flex;flex-direction:column;gap:1rem;">
      <p style="color:#aaa;font-size:0.95rem;margin:0 0 0.2rem;">Selecciona el modo de actualización de canales y vídeos:</p>
      <div class="update-options-list" style="display:flex;flex-direction:column;gap:0.8rem;">
        <button class="btn btn-update-option" id="btn-update-quick" data-focusable style="text-align:left;padding:0.9rem 1.1rem;line-height:1.4;">
          <div style="font-weight:700;font-size:1.05rem;color:#fff;">⚡ Actualización rápida</div>
          <div style="font-size:0.85rem;color:#bbb;margin-top:0.25rem;">Sincroniza perfil (favoritos, carátulas y fondos), metadatos de TMDB y canales con nuevos vídeos.</div>
        </button>
        <button class="btn btn-secondary btn-update-option" id="btn-update-full" data-focusable style="text-align:left;padding:0.9rem 1.1rem;line-height:1.4;">
          <div style="font-weight:700;font-size:1.05rem;color:#fff;">🔄 Forzar actualización completa</div>
          <div style="font-size:0.85rem;color:#bbb;margin-top:0.25rem;">Reescanea todos los canales desde cero y regenera la biblioteca entera.</div>
        </button>
      </div>
    </div>
  `, "Comprueba nuevos vídeos o reescanea canales");
  overlay.querySelector("#btn-update-quick").onclick = () => { close(); onQuick(); };
  overlay.querySelector("#btn-update-full").onclick = () => { close(); onFull(); };
  setTimeout(() => {
    overlay.querySelector("#btn-update-quick")?.focus();
  }, 50);
}
export function isExternalTitle(t) {
  return Boolean(
    t?.origen?.tipo === 'externo' ||
    t?.channel?.isExternal ||
    t?.isExternal ||
    (typeof t?.channel?.id === 'string' && t.channel.id.includes('_top_'))
  );
}
let CHECKED = false;
function getSectionSort(profileId, sectionId) {
  try { return localStorage.getItem(`tg_sort_${profileId}_${sectionId}`) || 'nombre'; } catch (_) { return 'nombre'; }
}
function setSectionSort(profileId, sectionId, sortType) {
  try { localStorage.setItem(`tg_sort_${profileId}_${sectionId}`, sortType); } catch (_) {}
}
function getSectionSortOrder(profileId, sectionId, currentSort = 'nombre') {
  try {
    const saved = localStorage.getItem(`tg_sort_dir_${profileId}_${sectionId}`);
    if (saved === 'asc' || saved === 'desc') return saved;
  } catch (_) {}
  return currentSort === 'nombre' ? 'asc' : 'desc';
}
function setSectionSortOrder(profileId, sectionId, order) {
  try { localStorage.setItem(`tg_sort_dir_${profileId}_${sectionId}`, order); } catch (_) {}
}
function getSectionViewMode(profileId, sectionId) {
  try { return localStorage.getItem(`tg_view_${profileId}_${sectionId}`) || 'grid'; } catch (_) { return 'grid'; }
}
function setSectionViewMode(profileId, sectionId, viewMode) {
  try { localStorage.setItem(`tg_view_${profileId}_${sectionId}`, viewMode); } catch (_) {}
}
function nextViewMode(current) { return current === 'grid' ? 'posters' : current === 'posters' ? 'logos' : 'grid'; }
function viewModeShortLabel(mode) { return mode === 'logos' ? 'Logos' : mode === 'posters' ? 'Carrusel' : 'Cuadrícula'; }

function sortTitles(items, sortType, sortOrder = 'desc') {
  const list = [...items];
  const mult = sortOrder === 'asc' ? 1 : -1;
  if (sortType === 'estreno') {
    return list.sort((a, b) => {
      const dateA = a.metadata?.date || a.yearHint || a.metadata?.release_date || a.metadata?.first_air_date || '';
      const dateB = b.metadata?.date || b.yearHint || b.metadata?.release_date || b.metadata?.first_air_date || '';
      if (dateA && dateB) {
        const cmp = String(dateA).localeCompare(String(dateB));
        if (cmp !== 0) return cmp * mult;
      } else if (dateA && !dateB) {
        return sortOrder === 'asc' ? -1 : 1;
      } else if (!dateA && dateB) {
        return sortOrder === 'asc' ? 1 : -1;
      }
      const msgA = a.ultimoMensajeFecha || 0;
      const msgB = b.ultimoMensajeFecha || 0;
      if (msgB !== msgA) return (msgA - msgB) * mult;
      const nameA = a.metadata?.name || a.metadata?.title || a.nombre || '';
      const nameB = b.metadata?.name || b.metadata?.title || b.nombre || '';
      return nameA.localeCompare(nameB, 'es', { numeric: true, sensitivity: 'base' });
    });
  }
  if (sortType === 'puntuacion') {
    return list.sort((a, b) => {
      const rA = Number(a.metadata?.imdbRating ?? a.metadata?.rating) || 0;
      const rB = Number(b.metadata?.imdbRating ?? b.metadata?.rating) || 0;
      if (rB !== rA) return (rA - rB) * mult;
      const dateA = a.metadata?.date || a.yearHint || '';
      const dateB = b.metadata?.date || b.yearHint || '';
      if (dateA && dateB) {
        const cmp = String(dateA).localeCompare(String(dateB));
        if (cmp !== 0) return cmp * mult;
      }
      const nameA = a.metadata?.name || a.metadata?.title || a.nombre || '';
      const nameB = b.metadata?.name || b.metadata?.title || b.nombre || '';
      return nameA.localeCompare(nameB, 'es', { numeric: true, sensitivity: 'base' });
    });
  }
  return list.sort((a, b) => {
    const nameA = a.metadata?.name || a.metadata?.title || a.nombre || '';
    const nameB = b.metadata?.name || b.metadata?.title || b.nombre || '';
    return nameA.localeCompare(nameB, 'es', { numeric: true, sensitivity: 'base' }) * (sortOrder === 'desc' ? -1 : 1);
  });
}

function applyOverridesAndUnbundle(titles = []) {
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
let BG_LIBRARY_PROMISE = null;
let BG_LIBRARY_DONE = false;
let BG_LIBRARY_STATUS = '';
let WAITING_USER_SCREEN = false;
// Turno del trabajo pesado de fondo (core/startupGate.js); no espera si alguien aguarda en pantalla esa carga
const bgCheckpoint = () => whenQuiet({ skipIf: () => WAITING_USER_SCREEN || !TITLES_CACHE?.length });
// Se resuelve en cuanto los canales están leídos (títulos disponibles), sin esperar a TMDB ni carátulas
let BG_SCAN_PROMISE = null;

function updateBackgroundProgress(statusText, done = null, total = null) {
  BG_LIBRARY_STATUS = statusText;
  if (WAITING_USER_SCREEN && !updateLibraryLoadScreen(statusText, done, total)) {
    const p = document.querySelector('.screen.center p');
    if (p) p.textContent = statusText;
  }
}

const refreshHomePosters = (p) => (TITLES_CACHE || []).forEach(t => { if (applyImagePrefs(t, p)) updateCardPosterInDom(t); });
function updateCardPosterInDom(title, profile = null) {
  if (!title) return;
  if (profile) applyImagePrefs(title, profile);
  updateTvCardPoster(title);
  const displayName = title.metadata?.name || title.metadata?.title || title.nombre;
  const posterUrl = title.metadata?.poster;
  document.querySelectorAll('.lib-card').forEach(card => {
    const cid = String(card.dataset.title || '');
    const isMatch = cid === String(title.id) || (title.tmdbId && card._titleData?.tmdbId && String(card._titleData.tmdbId) === String(title.tmdbId)) || (title.id && card._titleData?.id && String(card._titleData.id) === String(title.id));
    if (!isMatch) return;
    card._titleData = title;
    const nameEl = card.querySelector('.lib-card-name');
    if (nameEl && displayName) nameEl.textContent = displayName;
    const posterNameEl = card.querySelector('.poster-name');
    if (posterNameEl && displayName) posterNameEl.textContent = displayName;
    if (!posterUrl) return;
    const poster = card.querySelector('.lib-card-poster');
    if (!poster) return;
    poster.classList.add('has-poster');
    let image = poster.querySelector('img.poster-image');
    if (!image) {
      image = document.createElement('img');
      image.className = 'poster-image';
      image.loading = 'lazy';
      poster.prepend(image);
    }
    image.alt = displayName;
    image.setAttribute('data-poster-url', posterUrl);
    loadPoster(image, posterUrl);
  });
  document.querySelectorAll('.carousel-item').forEach(item => {
    const iid = String(item.dataset.title || '');
    if (iid !== String(title.id) && (!title.tmdbId || String(item._titleData?.tmdbId ?? '') !== String(title.tmdbId))) return;
    item._titleData = title;
    const img = item.querySelector('img.carousel-poster, img.carousel-logo');
    if (img && posterUrl) img.src = posterUrl;
  });
  if (String(document.querySelector('.detail')?.dataset.title) === String(title.id)) {
    if (profile) libraryViews.applyDetailMetadata(title, profile);
    if (title.isSaga) libraryViews.applySagaFilmMetadata(title);
  }
}

// fullDialogs: releer todos los diálogos aunque la lectura completa sea reciente («Actualización rápida»).
function startBackgroundLibraryCheck(tg, { force = false, targets = null, fullDialogs = false } = {}) {
  if (BG_LIBRARY_PROMISE) return BG_LIBRARY_PROMISE;
  BG_LIBRARY_DONE = false;
  BG_LIBRARY_STATUS = 'Comprobando nuevos vídeos…';
  const prevTitlesSnapshot = TITLES_CACHE ? [...TITLES_CACHE] : [];
  let scanReady;
  BG_SCAN_PROMISE = new Promise(r => { scanReady = r; });
  BG_LIBRARY_PROMISE = (async () => {
    try {
      await bgCheckpoint();
      const onProgress = (d, n) => updateBackgroundProgress(`Leyendo canales… ${d} de ${n}`, d, n);
      // Arranque por diferencias: con todo guardado, solo se lee lo que ha cambiado (startupDelta.js)
      let delta = null;
      if (!force && !targets && !fullDialogs && TITLES_CACHE?.length) {
        const extIds = new Set(((await kv.get('external_sources_v1').catch(() => [])) || []).map(e => String(e.id)));
        delta = await detectLibraryDelta({ client: tg.getClient(), channels: CHANNELS_CACHE, extIds });
        perfLog(`[bgLibrary] Arranque por diferencias: ${delta.mode}${delta.reason ? ` (${delta.reason})` : ''}${delta.changed ? `, ${delta.changed} canal(es)` : ''}.`);
      }
      let titles;
      // Un caption editado (p. ej. datos del evento de deportes) cambia la ficha del vídeo: se rehace aunque no haya novedades
      if (delta?.mode === 'unchanged' && !captionEditsNeedRebuild()) {
        titles = TITLES_CACHE; // ni se lee ni se reescribe la biblioteca: la Home sigue tal cual
        if (isPublishPending()) schedulePublish();
      } else {
        await bgCheckpoint();
        const refreshed = await refreshLibrary(tg, { force, onProgress, targets, quickChannels: (delta?.mode === 'quick' || delta?.mode === 'unchanged') ? delta.channels : null });
        titles = attachAutoCollections(mergeMoviesByTmdb(applyOverridesAndUnbundle(refreshed.titles || [])));
      }
      TITLES_CACHE = titles;
      CHECKED = true;
      scanReady(); // quien espera en pantalla ya puede abrir la Home; lo demás sigue en segundo plano
      // Lo que TMDB no supo identificar no se reintenta en cada arranque, solo pasadas 12 h o a mano.
      const tmdbMisses = loadTmdbMisses();
      const pendingTitles = titles.filter(t => !isExternalTitle(t) && needsTmdbEnrichment(t) && !isRecentTmdbMiss(tmdbMisses, t));
      if (pendingTitles.length > 0) {
        updateBackgroundProgress(`Identificando vídeos con TMDB (0/${pendingTitles.length})…`);
        // Trabajo invisible para el usuario: no aparece en la barra inferior, solo queda en el log
        const enrichStart = Date.now();
        let enrichLogged = 0;
        console.info(`[bgLibrary] Completando fichas y portadas en segundo plano: ${pendingTitles.length} pendientes.`);
        metadataController?.abort();
        metadataController = new AbortController();
        const profileId = localStorage.getItem('tgvideo_last_profile_id');
        const profiles = typeof getCachedProfiles === 'function' ? getCachedProfiles() : [];
        const curProfile = profiles.find(p => p.id === profileId) || profiles[0] || null;
        // La Home no lanza otra identificación en paralelo mientras esta está en marcha
        const bgRun = { profileId: (window.currentProfile || curProfile)?.id };
        BG_ENRICH = bgRun;
        await enrichInQuietBatches(enrichTitles, pendingTitles, { // por tandas, cuando el mando está quieto
          signal: metadataController.signal, skipIf: () => WAITING_USER_SCREEN,
          onProgress: (d, total) => {
            updateBackgroundProgress(`Identificando vídeos con TMDB (${d}/${total})…`);
            if (d - enrichLogged >= 50 || d === total) { enrichLogged = d; console.info(`[bgLibrary] Fichas y portadas: ${d} de ${total}.`); }
          },
          onUpdate: (title) => {
            if (title?.metadata?.poster) TMDB_ATTEMPTED.add(title.id);
            updateCardPosterInDom(title, window.currentProfile || curProfile);
          },
        }).finally(() => { if (BG_ENRICH === bgRun) BG_ENRICH = null; });
        pendingTitles.forEach(t => { if (t.metadata?.poster) TMDB_ATTEMPTED.add(t.id); });
        if (!metadataController.signal.aborted) saveTmdbMisses(tmdbMisses, pendingTitles);
        console.info(metadataController.signal.aborted
          ? '[bgLibrary] Fichas y portadas: detenido; se completará en el próximo arranque.'
          : `[bgLibrary] Fichas y portadas al día (${Math.round((Date.now() - enrichStart) / 1000)} s).`);
        persistTitlesMetadata();
        titles = attachAutoCollections(mergeMoviesByTmdb(titles));
        TITLES_CACHE = titles;
      }
      if (window.currentProfile) titles.forEach(t => applyImagePrefs(t, window.currentProfile)); // conservar portadas elegidas
      updateBackgroundProgress('Cargando carátulas…'); await bgCheckpoint();
      await prewarmPosterCache(titles);
      BG_LIBRARY_STATUS = '';
      BG_LIBRARY_DONE = true;

      const baseTitles = HOME_RENDERED_SNAPSHOT || prevTitlesSnapshot;
      const hasChanges = pendingTitles.some(t => t.metadata?.poster && !t.metadata?.fromCaption) || hasLibraryChanges(baseTitles, titles);
      TITLES_CACHE = titles;

      if (!hasChanges) {
        perfLog('[bgLibrary] Comprobación terminada: sin cambios. Se omite redibujado para evitar parpadeos.');
        return TITLES_CACHE;
      }

      perfLog(`[bgLibrary] Novedades detectadas (${titles.length} títulos totales).`);
      HOME_PROCESSED = { ref: null, profileId: null };
      await bgCheckpoint(); // el redibujado de la Home tampoco interrumpe la navegación
      const isViewingHome = document.querySelector('.home-screen') &&
        !document.querySelector('.modal-overlay, .art-video-player, .detail, .admin-view, .settings-view') &&
        ACTIVE_HOME_SECTION === 'inicio';

      if (!isViewingHome) {
        HOME_RENDERED_SNAPSHOT = null;
        // Los títulos ya vienen procesados (overrides, uniones, colecciones e imágenes del perfil): solo
        // falta el filtro de edad. Antes se descartaba este trabajo y la siguiente pestaña que se abría
        // (p. ej. Deportes) lo repetía entero: ~2,8 s de pantalla congelada en el Fire TV.
        const viewer = window.currentProfile;
        if (viewer?.id) {
          const visible = titles.filter(t => isTitleAllowedByProfileAge(t, viewer));
          TITLES_CACHE = visible;
          HOME_PROCESSED = { ref: visible, profileId: viewer.id };
        }
        perfLog('[bgLibrary] El usuario está en otra vista; actualización preparada en segundo plano.');
        return TITLES_CACHE;
      }

      const profileId = localStorage.getItem('tgvideo_last_profile_id');
      const profiles = typeof getCachedProfiles === 'function' ? getCachedProfiles() : [];
      const curProfile = profiles.find(p => p.id === profileId) || profiles[0];
      if (curProfile) {
        const bgSync = typeof window !== 'undefined' ? window.sync : null;
        if (bgSync) syncProfileOnly(bgSync, curProfile);
        // Mismo filtro de edad que el resto de ramas (antes la Home recibía también títulos no permitidos)
        const smoothTitles = titles.filter(t => isTitleAllowedByProfileAge(t, curProfile));
        const smoothOk = smoothUpdateHomeRows({
          titles: smoothTitles,
          progress: loadProgress(curProfile.id),
          newsPrefs: getNewsPrefs(curProfile),
          libraryViews,
          tg,
          sync: bgSync,
          profile: curProfile,
          loadPoster,
          cardHtml,
        });
        if (smoothOk) {
          HOME_RENDERED_SNAPSHOT = smoothTitles.map(t => ({ id: t.id, poster: t.metadata?.poster || null, metaId: t.metadata?.id || null, name: t.metadata?.name || t.nombre, filesCount: t.archivos?.length || 0, date: t.ultimoMensajeFecha || 0 }));
          TITLES_CACHE = smoothTitles;
          HOME_PROCESSED = { ref: smoothTitles, profileId: curProfile.id };
          perfLog('[bgLibrary] Novedades incorporadas suavemente con animación en la Home.');
        } else {
          // Los títulos ya vienen procesados: solo falta el filtro de edad (como en la rama de otra vista).
          // Antes se recalculaban enteros aquí: otros ~2,9 s de pantalla congelada (log del 08/12).
          const visible = titles.filter(t => isTitleAllowedByProfileAge(t, curProfile));
          TITLES_CACHE = visible;
          HOME_PROCESSED = { ref: visible, profileId: curProfile.id };
          showHome(tg, bgSync, curProfile, { fast: true });
        }
      }
      return TITLES_CACHE;
    } catch (err) {
      console.error('[bgLibrary] Error en segundo plano:', err);
      BG_LIBRARY_DONE = true;
      if (!TITLES_CACHE) TITLES_CACHE = [];
      return TITLES_CACHE;
    } finally {
      scanReady();
    }
  })();
  return BG_LIBRARY_PROMISE;
}

async function syncProfileOnly(sync, profile) {
  try {
    if (sync && profile?.id) {
      const remote = await sync.pullProfile(profile.id).catch(e => { console.warn('[sync] pullProfile error', e); return null; });
      if (remote) {
        let progressChanged = false;
        if (remote.progress) {
          const oldPrg = loadProgress(profile.id);
          const mergedPrg = sync.mergeProgress(oldPrg, remote.progress);
          if (JSON.stringify(oldPrg) !== JSON.stringify(mergedPrg)) progressChanged = true;
          writeFullProgress(profile.id, mergedPrg);
        }
        const remoteFavs = mergeFavorites(remote.favorites || [], remote.profile?.favorites || []);
        const localFavs = loadFavorites(profile.id);
        const mergedFavs = mergeFavorites(localFavs, remoteFavs);
        saveFavorites(profile.id, mergedFavs);
        profile.favorites = mergedFavs;
        const remoteImg = { ...(remote.image_prefs || {}), ...(remote.profile?.image_prefs || {}) };
        const mergedImg = syncImagePrefsWithRemote(profile, remoteImg);
        profile.image_prefs = mergedImg; refreshHomePosters(profile);
        if (sync?.pullImagePrefs) {
          sync.pullImagePrefs(profile.id).then(dedicated => {
            if (dedicated) { profile.image_prefs = syncImagePrefsWithRemote(profile, dedicated); refreshHomePosters(profile); }
          }).catch(() => {});
        }
        if (remote.profile?.devices) {
          profile.devices = { ...(remote.profile.devices || {}), ...(profile.devices || {}) };
        }
        if (remote.profile?.tv_seen) { mergeRemoteSeen(profile.id, remote.profile.tv_seen); profile.tv_seen = remote.profile.tv_seen; }
        // Nombre, avatar, PIN, edad y Novedades cambiados en otro equipo (gana el cambio más reciente)
        const fieldsChanged = applyRemoteProfileFields(profile, remote.profile, sync);
        if (fieldsChanged.includes('maxAgeRating')) HOME_PROCESSED = { ref: null, profileId: null }; // se aplica al volver a la Home
        if (remote.profile?.ui_scale !== undefined && profile.ui_scale === undefined) {
          profile.ui_scale = remote.profile.ui_scale;
        }
        if (mergedFavs.length > remoteFavs.length) {
          sync.pushProfile({
            profile,
            progress: loadProgress(profile.id),
            favorites: mergedFavs,
            image_prefs: mergedImg,
          }).catch(e => console.warn('[sync] push merged error', e));
        }
        if (progressChanged && isTvSkinActive()) {
          // Skin Android TV: cambia solo la fila «Seguir viendo» (antes nunca llegaba a repintarse)
          if (TITLES_CACHE?.length) updateTvContinueRow({ titles: TITLES_CACHE, progress: loadProgress(profile.id), profile, getNewsPrefs });
        } else if (progressChanged && ACTIVE_HOME_SECTION === 'inicio' && TITLES_CACHE?.length) {
          try {
            updateHomeContinueWatching({
              titles: TITLES_CACHE,
              progress: loadProgress(profile.id),
              profile,
              tg: (typeof window !== "undefined" ? window.tg : null),
              sync,
              libraryViews,
              loadPoster,
              esc,
              cardHtml,
              getNewsPrefs,
            });
          } catch (_) {}
        }
      }
    }
  } catch (err) {
    console.warn('[sync] Error sincronizando perfil', err);
  }
}

// Sin biblioteca en memoria: se espera SOLO a leer los canales (con una pantalla que explica qué pasa).
// La identificación TMDB y las carátulas siguen en segundo plano con la Home ya abierta, que se va
// completando sola; antes se esperaba a todo y una videoteca grande parecía colgada durante minutos.
async function loadAndSyncAll(tg, sync, profile, { force = false } = {}) {
  const firstRun = !(await kv.get(LIB_KEY).catch(() => null))?.titles?.length;
  hideStartupSplash({ immediate: true }); showLibraryLoadScreen(app, { firstRun, status: 'Sincronizando perfil…' });
  await syncProfileOnly(sync, profile);
  WAITING_USER_SCREEN = true;
  updateBackgroundProgress(BG_LIBRARY_STATUS || 'Conectando con tus canales…');
  if (force && BG_LIBRARY_PROMISE && !BG_LIBRARY_DONE) { metadataController?.abort(); await BG_LIBRARY_PROMISE.catch(() => {}); }
  if (force || !BG_LIBRARY_PROMISE || BG_LIBRARY_DONE) {
    BG_LIBRARY_PROMISE = null;
    startBackgroundLibraryCheck(tg, { force, fullDialogs: true });
  }
  await BG_SCAN_PROMISE;
  WAITING_USER_SCREEN = false;
  if (!TITLES_CACHE) TITLES_CACHE = [];
  TITLES_CACHE.forEach(t => applyImagePrefs(t, profile));
  return TITLES_CACHE;
}

async function showHome(tg, sync, profile, { fast = false, reload = false, force = false, focusTitleId = null, focusRowId = null, focusCardIndex = null, focusExpandBtn = false, focusSort = null, focusSortToggle = false, focusViewBtn = false, selectedSection = ACTIVE_HOME_SECTION, fromPointer = false } = {}) {
  applyProfileScale(profile);
  if (typeof window !== 'undefined') window.currentProfile = profile;
  if (selectedSection !== 'inicio') {
    setBackHandler(() => {
      destroyCarousel();
      showHome(tg, sync, profile, { selectedSection: 'inicio' });
    });
  } else {
    setBackHandler(() => showProfileSelector(tg, sync));
  }
  const tStart = perfNow();
  if (reload || !TITLES_CACHE || TITLES_CACHE.length === 0) {
    TMDB_ATTEMPTED.clear();
    HOME_PROCESSED = { ref: null, profileId: null };
    await loadAndSyncAll(tg, sync, profile, { force });
    perfLog(`loadAndSyncAll ${Math.round(perfNow() - tStart)} ms`);
  }
  let titles = TITLES_CACHE || [];
  const canReuse = !reload && HOME_PROCESSED.ref === TITLES_CACHE && HOME_PROCESSED.profileId === profile.id;
  if (canReuse) {
    titles.forEach(t => applyImagePrefs(t, profile)); // las elegidas pueden haber llegado después (sync)
    perfLog(`showHome(${selectedSection}): procesado reutilizado (${titles.length} títulos)`);
  } else {
    const tProc = perfNow();
    titles = applyOverridesAndUnbundle(titles);
    titles = titles.filter(t => isTitleAllowedByProfileAge(t, profile));
    titles = attachAutoCollections(mergeMoviesByTmdb(titles));
    titles = titles.filter(t => isTitleAllowedByProfileAge(t, profile));
    TITLES_CACHE = titles;
    titles.forEach(t => applyImagePrefs(t, profile));
    const tPrewarm = perfNow();
    // Precalentar carátulas cacheadas en memoria en segundo plano sin bloquear la UI
    const warm = prewarmPosterCache(titles).catch(() => {}); // con la pantalla de carga delante se espera un poco
    if (isStartupSplashVisible()) await Promise.race([warm, sleepMs(800)]);
    perfLog(`showHome(${selectedSection}): procesado ${Math.round(tPrewarm - tProc)} ms (${titles.length} títulos)`);
    HOME_PROCESSED = { ref: titles, profileId: profile.id };
  }
  const tBuild = perfNow();
  const progress = loadProgress(profile.id);
  const rows = buildHomeRows(titles, progress, getNewsPrefs(profile));
  const titleById = new Map();
  for (const t of titles) {
    titleById.set(String(t.id), t);
    if (t.tmdbId) {
      if (!titleById.has(String(t.tmdbId))) titleById.set(String(t.tmdbId), t);
      if (!titleById.has(`tmdb:${t.tmdbId}`)) titleById.set(`tmdb:${t.tmdbId}`, t);
    }
    if (t.archivos) {
      for (const f of t.archivos) {
        const fileKey = `${f.channel}:${f.messageId}`;
        if (!titleById.has(fileKey)) titleById.set(fileKey, t);
      }
    }
  }
  const favIds = loadFavorites(profile.id);
  const seenFavs = new Set();
  const favoriteTitles = [];
  for (const id of favIds) {
    const t = titleById.get(String(id));
    if (t && !seenFavs.has(t.id)) {
      seenFavs.add(t.id);
      favoriteTitles.push(t);
    }
  }
  const extSources = (await kv.get("external_sources_v1").catch(() => [])) || [];
  const externalTitles = titles.filter(t => isExternalTitle(t));
  const collectionTitles = titles.filter(t => (t.isSaga || t.metadata?.tipo === 'collection') && !isExternalTitle(t));
  const movieTitles = titles.filter(t => t.tipo === 'pelicula' && !t.isSaga && t.metadata?.tipo !== 'collection' && !isExternalTitle(t));
  const seriesTitles = titles.filter(t => t.tipo === 'serie' && !isExternalTitle(t));
  const sportTitles = titles.filter(t => t.tipo === 'deporte' && !isExternalTitle(t));
  const musicTitles = titles.filter(t => t.tipo === 'musica' && !isExternalTitle(t));
  const sectionDefs = [
    { id: 'inicio', label: 'Inicio', items: titles },
    ...(favoriteTitles.length ? [{ id: 'favoritos', label: 'Favoritos', items: favoriteTitles }] : []),
    ...(movieTitles.length ? [{ id: 'peliculas', label: 'Películas', items: movieTitles }] : []),
    ...(seriesTitles.length ? [{ id: 'series', label: 'Series', items: seriesTitles }] : []),
    { id: 'deportes', label: 'Deportes', items: sportTitles },
    ...(musicTitles.length ? [{ id: 'musica', label: 'Música', items: musicTitles }] : []),
    ...(collectionTitles.length ? [{ id: 'colecciones', label: 'Colecciones', items: collectionTitles }] : []),
    ...(SHOW_EXTERNALS_SECTION && (externalTitles.length || extSources.length) ? [{ id: 'externos', label: 'Externo', items: externalTitles }] : []),
  ];
  const openProfileMenu = () => showProfileMenu({ profile, sync, libraryTitles: titles,
    onSwitch: () => showProfileSelector(tg, sync), onChanged: () => showHome(tg, sync, profile),
    onOpenAdmin: () => showAdminView({ tg, sync, profile, titles: TITLES_CACHE, onBack: () => showHome(tg, sync, profile) }),
    onGlobalChanged: () => { TITLES_CACHE?.forEach(t => delete t.metadata); showHome(tg, sync, profile); } });
  // Skin opcional "Android TV" (Ajustes > Skin, por dispositivo): pinta su propia pantalla con los mismos datos
  if (isTvSkinActive()) {
    ACTIVE_HOME_SECTION = selectedSection;
    return renderTvSkin({ tg, sync, profile, titles, sectionDefs, rows, selectedSection, focusTitleId, focusRowId, libraryViews, showHome, openProfileMenu });
  }
  clearTvSkinMarker();
  const isSearch = selectedSection === 'buscar' && titles.length > 0;
  if (!isSearch && !sectionDefs.some(section => section.id === selectedSection)) selectedSection = sectionDefs[0]?.id || 'inicio';
  const enteringExternals = selectedSection === 'externos' && ACTIVE_HOME_SECTION !== 'externos';
  ACTIVE_HOME_SECTION = selectedSection;
  const activeSection = sectionDefs.find(section => section.id === selectedSection);
  const isExternalsTab = selectedSection === 'externos';
  const isCategorySection = selectedSection !== 'inicio' && !isSearch && !isExternalsTab;
  const currentView = isCategorySection ? getSectionViewMode(profile.id, selectedSection) : 'grid';
  const isCarousel = isCategorySection && (currentView === 'posters' || currentView === 'logos');
  const categoryToolsHtml = (inHeader = false) => {
    const currentSort = getSectionSort(profile.id, selectedSection);
    const currentOrder = getSectionSortOrder(profile.id, selectedSection, currentSort);
    const isSortExpanded = false;
    return `
      <div class="${inHeader ? 'category-header--in-header' : 'category-header-inner'}" role="region" aria-label="Herramientas de ordenación y vista">
        <div class="category-sort-bar ${isSortExpanded ? 'is-expanded' : ''}" role="group" aria-label="Ordenar por">
          <button type="button" class="category-sort-toggle" data-focusable aria-expanded="${isSortExpanded}" aria-haspopup="true" title="Desplegar opciones de ordenación (actual: orden ${currentOrder === 'asc' ? 'ascendente' : 'descendente'})">
            <span class="category-sort-label">Ordenar:</span>
            <span class="category-sort-icon" aria-hidden="true">${currentOrder === 'asc' ? '↑' : '↓'}</span>
          </button>
          <div class="category-sort-options">
            <button type="button" class="category-sort-btn ${currentSort === 'nombre' ? 'active' : ''}" data-focusable data-sort="nombre" aria-pressed="${currentSort === 'nombre'}">Nombre</button>
            <button type="button" class="category-sort-btn ${currentSort === 'estreno' ? 'active' : ''}" data-focusable data-sort="estreno" aria-pressed="${currentSort === 'estreno'}">Fecha de estreno</button>
            <button type="button" class="category-sort-btn ${currentSort === 'puntuacion' ? 'active' : ''}" data-focusable data-sort="puntuacion" aria-pressed="${currentSort === 'puntuacion'}">Puntuación</button>
          </div>
        </div>
        <div class="category-views-bar" role="group" aria-label="Modo de vista">
          <span class="category-views-label">Vista:</span>
          <button type="button" class="category-view-btn" data-focusable data-view="${currentView}" title="Cambiar modo de vista" aria-label="Cambiar vista, actual: ${viewModeShortLabel(currentView)}">${viewModeShortLabel(currentView)}</button>
        </div>
      </div>`;
  };
  const body = (!titles.length && !isExternalsTab) ? `
      <div class="home-empty"><h2>Hola, ${esc(profile.name)}</h2>
        <p>No se han encontrado canales de vídeo.</p>
        <p style="opacity:.6;margin-top:.5rem">Los canales deben terminar en <code>::Series::tgstorage</code> o <code>::Películas::tgstorage</code></p></div>`
    : isSearch ? searchViewHtml()
    : isExternalsTab ? '<div id="externals-view-mount"></div>'
    : selectedSection !== 'inicio' ? (() => {
        const currentSort = getSectionSort(profile.id, selectedSection);
        const currentOrder = getSectionSortOrder(profile.id, selectedSection, currentSort);
        const sortedItems = sortTitles(activeSection?.items || [], currentSort, currentOrder);
        const initialChunk = isCarousel ? sortedItems : sortedItems.slice(0, 80);
        // Deportes: competiciones agrupadas por deporte (todas de una vez; son pocas fichas)
        const gridHtml = selectedSection === 'deportes'
          ? groupSportsTitles(sortedItems).map(g => `<h3 class="category-grid-heading">${esc(g.sport)}</h3>${g.items.map(t => cardHtml(t, progress)).join('')}`).join('')
          : initialChunk.map(t => cardHtml(t, progress)).join('');
        return `
      <section class="category-view ${isCarousel ? 'category-view--carousel' : 'category-view--grid'}" aria-label="${esc(activeSection?.label || '')}">
        ${isCarousel ? `<div class="carousel-host" id="carousel-host"></div>` : `<div class="category-grid">${gridHtml}</div>`}
      </section>`;
      })()
    : rows.map(r => `
      <section class="row" data-row-id="${esc(r.id)}">
        <div class="row-header">
          <h2 class="row-title">${esc(r.title)}</h2>
        </div>
        <div class="row-track">
          <div class="lib-card row-expand-card" tabindex="0" data-focusable data-row-id="${esc(r.id)}" title="Ver todos en cuadrícula" aria-label="Ver todos ${esc(r.title)}">
            <div class="row-expand-card-inner">
              <span class="row-expand-plus">+</span>
            </div>
          </div>
          ${r.items.map(t => cardHtml(t, progress)).join('')}
        </div>
      </section>`).join('');
  showScreen(`
    <div class="screen home-screen ${isCarousel ? 'home-screen--carousel' : ''}">
      <header class="home-header ${isCarousel ? 'home-header--carousel' : ''}">
        <div class="home-logo" id="home-logo" title="TGVideo" role="banner">TGVideo</div>
        ${sectionDefs.length ? `<nav class="home-nav" aria-label="Secciones"><button class="home-nav-item nav-search-btn ${isSearch ? 'active' : ''}" data-focusable data-section="buscar" type="button" aria-label="Buscar" title="Buscar" aria-current="${isSearch ? 'page' : 'false'}"><span class="nav-search-icon" aria-hidden="true">🔍</span></button>${sectionDefs.map(section => `<button class="home-nav-item ${section.id === selectedSection ? 'active' : ''}" data-focusable data-section="${esc(section.id)}" type="button" aria-current="${section.id === selectedSection ? 'page' : 'false'}">${esc(section.label)}</button>`).join('')}</nav>` : ''}
        ${isCategorySection ? categoryToolsHtml(true) : ''}
        <div class="home-actions">
          <button class="btn-icon" data-focusable id="btn-reload" title="Actualizar biblioteca" aria-label="Actualizar">↻</button>
          <div class="home-profile" tabindex="0" data-focusable id="btn-change-profile" title="${esc(profile.name)}" aria-label="Perfil: ${esc(profile.name)}">
            <div class="avatar small">${profileAvatar(profile)}</div>
            <span class="profile-update-dot" id="profile-update-dot" style="display:none;" title="Nueva versión disponible"></span>
          </div>
        </div>
      </header>
      <main class="home-main ${isCarousel ? 'home-main--carousel' : ''}">${body}</main>
    </div>`);
  const activeNav = document.querySelector('.home-nav-item.active');
  if (activeNav) {
    requestAnimationFrame(() => {
      activeNav.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    });
  }
  document.querySelectorAll('.home-nav-item').forEach(button => {
    button.onclick = (e) => {
      button.blur();
      button.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
      destroyCarousel();
      perfLog(`click pestaña -> ${button.dataset.section}`);
      showHome(tg, sync, profile, { fast: true, selectedSection: button.dataset.section, fromPointer: e.detail > 0 });
    };
  });
  if (isExternalsTab) {
    const extMount = document.getElementById('externals-view-mount');
    if (extMount) {
      renderExternalsView({
        tg,
        sync,
        profile,
        externalTitles,
        extSources,
        libraryViews,
        showHome,
        app: extMount,
        restoreState: enteringExternals,
      });
    }
  }
  if (selectedSection === 'deportes') mountSportsSection({ tg, sync, profile, showHome, hasItems: sportTitles.length > 0 });
  if (isSearch) {
    mountSearchView({
      titles,
      cardHtml: t => cardHtml(t, progress),
      onOpen: t => libraryViews.showDetail(tg, sync, profile, t),
      afterRender: root => root.querySelectorAll('.lib-card-poster img.poster-image').forEach(img => {
        const url = img.getAttribute('data-poster-url') || img.src;
        if (url) loadPoster(img, url);
      }),
    });
    setBackHandler(() => showHome(tg, sync, profile, { selectedSection: 'inicio' }));
  }
  // Plegado y despliegue del selector "Ordenar:"
  const sortBar = document.querySelector('.category-sort-bar:not(.search-bar)');
  const sortToggle = document.querySelector('.category-sort-toggle');
  if (sortBar && sortToggle) {
    const expandSort = () => {
      sortBar.classList.add('is-expanded');
      sortToggle.setAttribute('aria-expanded', 'true');
    };
    const collapseSort = () => {
      sortBar.classList.remove('is-expanded');
      sortToggle.setAttribute('aria-expanded', 'false');
    };
    sortToggle.onclick = (e) => {
      e.stopPropagation();
      const isExpanded = sortBar.classList.contains('is-expanded');
      if (isExpanded) {
        collapseSort();
      } else {
        expandSort();
        const activeBtn = sortBar.querySelector('.category-sort-btn.active') || sortBar.querySelector('.category-sort-btn');
        activeBtn?.focus();
      }
    };

    // Prevenir que toques dentro de la barra en iOS/iPhone disparen cierres accidentales
    sortBar.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });
    sortBar.addEventListener('focusout', (e) => {
      // Solo colapsar si el foco salió a otro elemento fuera de sortBar (en iOS relatedTarget es null al tocar).
      if (e.relatedTarget && !sortBar.contains(e.relatedTarget)) {
        collapseSort();
      }
    });
    const handleOutsideSort = (e) => {
      if (!sortBar.contains(e.target)) {
        collapseSort();
      }
    };
    document.addEventListener('pointerdown', handleOutsideSort, { passive: true });
  }
  document.querySelectorAll('.category-sort-btn').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      btn.blur();
      const sortType = btn.dataset.sort;
      const currentSort = getSectionSort(profile.id, selectedSection);
      const currentOrder = getSectionSortOrder(profile.id, selectedSection, currentSort);
      if (sortType === currentSort) {
        // Al pulsar sobre el que ya estaba seleccionado, se cambia el sentido (ascendente/descendente)
        const nextOrder = currentOrder === 'desc' ? 'asc' : 'desc';
        setSectionSortOrder(profile.id, selectedSection, nextOrder);
      } else {
        // Al seleccionar un nuevo criterio, se aplica su orden por defecto
        const defaultOrder = sortType === 'nombre' ? 'asc' : 'desc';
        setSectionSort(profile.id, selectedSection, sortType);
        setSectionSortOrder(profile.id, selectedSection, defaultOrder);
      }
      showHome(tg, sync, profile, { fast: true, selectedSection, focusSortToggle: true, fromPointer: e.detail > 0 });
    };
  });
  const viewBtn = document.querySelector('.category-view-btn');
  if (viewBtn) {
    viewBtn.onclick = (e) => {
      e.stopPropagation();
      const current = getSectionViewMode(profile.id, selectedSection);
      const next = nextViewMode(current);
      setSectionViewMode(profile.id, selectedSection, next);
      showHome(tg, sync, profile, { fast: true, selectedSection, focusViewBtn: true, fromPointer: e.detail > 0 });
    };
  }
  if (isCarousel) {
    const carouselHost = document.getElementById('carousel-host');
    if (carouselHost && activeSection?.items) {
      const currentSort = getSectionSort(profile.id, selectedSection);
      const currentOrder = getSectionSortOrder(profile.id, selectedSection, currentSort);
      const sortedItems = sortTitles(activeSection?.items || [], currentSort, currentOrder);
      mountCarousel(carouselHost, {
        items: sortedItems,
        mode: currentView,
        initialId: focusTitleId,
        allTitles: titles,
        onOpen: (t) => {
          if (t) libraryViews.showDetail(tg, sync, profile, t);
        },
      });
    }
  } else {
    destroyCarousel();
  }
  document.getElementById('btn-change-profile').onclick = openProfileMenu;
    if (isAndroidApp()) {
    checkForUpdate().then(updateInfo => {
      if (updateInfo?.hasUpdate) {
        const dot = document.getElementById('profile-update-dot');
        if (dot) dot.style.display = 'block';
      }
    }).catch(() => {});
  }
  document.getElementById('btn-reload').onclick = () => {
    showUpdateDialog({
      onQuick: () => showHome(tg, sync, profile, { reload: true, force: false }),
      onFull: () => showHome(tg, sync, profile, { reload: true, force: true }),
    });
  };
  document.querySelectorAll('#app .row-expand-card').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const rowId = btn.dataset.rowId;
      const r = rows.find(x => x.id === rowId);
      if (r) libraryViews.showGroupGrid(tg, sync, profile, r);
    };
  });
  document.querySelectorAll('#app .category-grid .lib-card[data-title]').forEach(card => {
    const t = titles.find(x => String(x.id) === String(card.dataset.title));
    if (t) card._titleData = t;
    card.onclick = () => {
      if (t) libraryViews.showDetail(tg, sync, profile, t);
    };
  });

  // Carga progresiva en cuadrícula de sección (evita bloquear la interfaz en colecciones de miles de títulos)
  if (!isCarousel && isCategorySection && activeSection?.items) {
    const currentSort = getSectionSort(profile.id, selectedSection);
    const currentOrder = getSectionSortOrder(profile.id, selectedSection, currentSort);
    const fullSorted = sortTitles(activeSection.items || [], currentSort, currentOrder);
    const gridEl = document.querySelector('.category-grid');
    if (gridEl && fullSorted.length > gridEl.querySelectorAll('.lib-card[data-title]').length) {
      // Se continúa desde las tarjetas ya pintadas (las primeras vienen en el HTML inicial)
      let loadedCards = gridEl.querySelectorAll('.lib-card[data-title]').length;
      watchProgressiveLoad({
        listEl: gridEl,
        hasMore: () => loadedCards < fullSorted.length,
        loadMore: () => {
          const nextBatch = fullSorted.slice(loadedCards, loadedCards + 60);
          loadedCards += nextBatch.length;
          const range = document.createRange();
          const frag = range.createContextualFragment(nextBatch.map(t => cardHtml(t, progress)).join(''));
          frag.querySelectorAll('.lib-card[data-title]').forEach(card => {
            const t = titles.find(x => String(x.id) === String(card.dataset.title));
            if (t) card._titleData = t;
            card.onclick = () => {
              if (t) libraryViews.showDetail(tg, sync, profile, t);
            };
          });
          frag.querySelectorAll('.lib-card-poster img.poster-image').forEach(img => {
            const url = img.getAttribute('data-poster-url') || img.src;
            if (url) loadPoster(img, url);
          });
          gridEl.appendChild(frag);
        },
      });
    }
  }
  document.querySelectorAll('#app .row').forEach(rowEl => {
    const rowId = rowEl.dataset.rowId;
    rowEl.querySelectorAll('.lib-card[data-title]').forEach((card, idx) => {
      const t = titles.find(x => String(x.id) === String(card.dataset.title));
      if (t) card._titleData = t;
      card.onclick = () => {
        if (t) libraryViews.showDetail(tg, sync, profile, t, { fromRowId: rowId, fromCardIndex: idx + 1 });
      };
    });
  });
  document.querySelectorAll('.lib-card-poster img.poster-image').forEach(img => {
    const url = img.getAttribute('data-poster-url') || img.src;
    if (url) loadPoster(img, url);
  });
  setTimeout(() => {
    let el = null;
    if (focusViewBtn) {
      el = document.querySelector('.category-view-btn');
    } else if (focusSortToggle) {
      el = document.querySelector('.category-sort-toggle');
    } else if (focusSort && !fromPointer) {
      document.querySelector('.category-sort-bar')?.classList.add('is-expanded');
      el = document.querySelector(`.category-sort-btn[data-sort="${focusSort}"]`);
    } else if (isCarousel) {
      el = document.querySelector('.carousel-stage');
    }
    if (focusRowId && focusExpandBtn) {
      el = document.querySelector(`.row[data-row-id="${focusRowId}"] .row-expand-card`);
    } else if (focusRowId && focusTitleId) {
      el = document.querySelector(`.row[data-row-id="${focusRowId}"] .lib-card[data-title="${focusTitleId}"]`);
    }
    if (!el && focusRowId && typeof focusCardIndex === "number") {
      const row = document.querySelector(`.row[data-row-id="${focusRowId}"]`);
      el = row?.querySelectorAll(".row-track > [data-focusable]")?.[focusCardIndex];
    }
    if (!el && focusTitleId) {
      el = document.querySelector(`.lib-card[data-title="${focusTitleId}"]`);
    }
    if (!el && isSearch) {
      el = focusTitleId ? document.querySelector(`#search-results .lib-card[data-title="${focusTitleId}"]`) : null;
      el ||= document.getElementById('search-input');
      if (el) { el.focus({ preventScroll: true }); return; }
    }
    if (!el && !fromPointer) {
      // Categorías enfocan su pestaña activa en navegación D-Pad; Inicio mantiene el foco en la primera carátula.
      el = selectedSection !== 'inicio' ? document.querySelector('.home-nav-item.active') : null;
      el ||= document.querySelector('.row[data-row-id="continue"] .row-track .lib-card[data-title]')
        || document.querySelector('.row-track .lib-card[data-title]');
    }
    if (!el && !fromPointer) {
      el = document.querySelector('.home-nav-item.active, [data-focusable]');
    }
    if (el) {
      if (el.closest('.row')) {
        // Fila de la home: un único desplazamiento (centrada; la primera fila al tope con su título entero)
        focusInRow(el, { behavior: fromPointer ? 'auto' : 'smooth' });
      } else {
        el.focus({ preventScroll: true });
        if (!fromPointer) el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
      }
    }
  }, 80);
  perfLog(`showHome(${selectedSection}): render HTML+eventos ${Math.round(perfNow() - tBuild)} ms, total ${Math.round(perfNow() - tStart)} ms`);
  requestAnimationFrame(() => requestAnimationFrame(() => perfLog(`showHome(${selectedSection}): pintado en pantalla ${Math.round(perfNow() - tStart)} ms`)));
  HOME_RENDERED_SNAPSHOT = (TITLES_CACHE || []).map(t => ({ id: t.id, poster: t.metadata?.poster || null, metaId: t.metadata?.id || null, name: t.metadata?.name || t.nombre, filesCount: t.archivos?.length || 0, date: t.ultimoMensajeFecha || 0 }));
  let metaSaveTimer = null;
  const saveMetaDebounced = () => {
    clearTimeout(metaSaveTimer);
    metaSaveTimer = setTimeout(persistTitlesMetadata, 1500);
  };
  let reattachTimer = null;
  const scheduleReattach = () => {
    clearTimeout(reattachTimer);
    reattachTimer = setTimeout(() => {
      if (!metadataController.signal.aborted && TITLES_CACHE) {
        const beforeCount = TITLES_CACHE.length;
        const newTitles = attachAutoCollections(mergeMoviesByTmdb(TITLES_CACHE));
        if (newTitles.length !== beforeCount) {
          TITLES_CACHE = newTitles;
          HOME_PROCESSED = { ref: null, profileId: null };
          if (document.querySelector('.home-screen') && !document.querySelector('.carousel-stage:focus, .carousel-stage.dpad-focused') && selectedSection === 'colecciones') {
            showHome(tg, sync, profile, { focusSort: getSectionSort(profile.id, selectedSection), fromPointer: true });
          }
        }
      }
    }, 2500);
  };
  const pendingBg = titles.filter(t => !isExternalTitle(t) && (!TMDB_ATTEMPTED.has(t.id) || !t.metadata?.poster) && needsTmdbEnrichment(t));
  if (BG_ENRICH && BG_ENRICH.profileId === profile.id) {
    if (pendingBg.length) perfLog(`TMDB en segundo plano ya en curso; ${pendingBg.length} pendientes nuevos esperan`);
  } else if (pendingBg.length > 0) {
    metadataController?.abort();
    metadataController = new AbortController();
    const bgRun = { profileId: profile.id };
    BG_ENRICH = bgRun;
    const tEnrich = perfNow();
    perfLog(`TMDB segundo plano: ${pendingBg.length} títulos`);
    enrichTitles(pendingBg, { signal: metadataController.signal, onUpdate: title => {
      if (title?.metadata?.poster) TMDB_ATTEMPTED.add(title.id);
      saveMetaDebounced();
      if (title.metadata?.collection || (title.isSaga && title.archivos?.some(f => f.metadata))) {
        scheduleReattach();
      }
      updateCardPosterInDom(title, profile);
    } }).then(() => {
      pendingBg.forEach(t => { if (t.metadata?.poster) TMDB_ATTEMPTED.add(t.id); });
      // Tras enriquecer, re-agrupar películas con el mismo TMDB y colecciones automáticas
      if (!metadataController.signal.aborted && TITLES_CACHE) {
        const before = TITLES_CACHE.length;
        TITLES_CACHE = attachAutoCollections(mergeMoviesByTmdb(TITLES_CACHE));
        if (TITLES_CACHE.length !== before) {
          HOME_PROCESSED = { ref: null, profileId: null };
          if (document.querySelector('.home-screen') && !document.querySelector('.carousel-stage:focus, .carousel-stage.dpad-focused') && selectedSection === 'colecciones') {
            showHome(tg, sync, profile, { selectedSection: ACTIVE_HOME_SECTION, focusSort: getSectionSort(profile.id, ACTIVE_HOME_SECTION), fromPointer: true });
          }
        }
      }
    }).catch(() => {}).finally(() => {
      perfLog(`TMDB segundo plano terminado en ${Math.round(perfNow() - tEnrich)} ms`);
      if (BG_ENRICH === bgRun) BG_ENRICH = null;
    });
  }
}

// ---------- Selector de perfiles ----------
async function showProfileSelector(tg, sync) {
  applyProfileScale(null); hideStartupSplash({ immediate: true });
  let profiles = typeof getCachedProfiles === 'function' ? getCachedProfiles() : [];
  let isRendered = false;
  const render = (profilesList) => {
    isRendered = true;
    const cards = profilesList.map(p => `
      <div class="profile-card" tabindex="0" data-focusable data-id="${p.id}">
        <div class="avatar">${profileAvatar(p)}</div>
        <div class="profile-name">${esc(p.name)}</div>
      </div>`).join('');
    const addCard = `
      <div class="profile-card add-profile" tabindex="0" data-focusable id="btn-add-profile">
        <div class="avatar add">+</div>
        <div class="profile-name">Añadir perfil</div>
      </div>`;
    showScreen(`
      <div class="screen profiles-screen">
        <h1 class="profiles-title">¿Quién está ahí?</h1>
        <div class="profiles-centered-container">
          <div class="profiles-side-spacer" aria-hidden="true"></div>
          <div class="profiles-grid">${cards}</div>
          <div class="profiles-add-wrapper">${addCard}</div>
        </div>
        <button id="btn-logout" data-focusable class="logout-btn">Cerrar sesión</button>
      </div>`);
    const lastProfileId = localStorage.getItem('tgvideo_last_profile_id') || profilesList[0]?.id;
    setTimeout(() => {
      let target = null;
      if (lastProfileId) {
        target = document.querySelector(`.profile-card[data-id="${lastProfileId}"]`);
      }
      if (!target) {
        target = document.querySelector('.profile-card[data-id], #btn-add-profile');
      }
      if (target) {
        target.focus();
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
      }
    }, 60);
    document.querySelectorAll('.profile-card[data-id]').forEach(card => {
      card.addEventListener('click', async () => {
        const id = card.dataset.id;
        const profile = profilesList.find(p => p.id === id);
        if (profile) {
          localStorage.setItem('tgvideo_last_profile_id', profile.id);
        }
        if (profile) {
          // Pantalla de carga (ui/startupSplash.js) y fondo en pausa hasta que la Home esté pintada
          const releaseHold = beginStartupHold('abrir perfil');
          showStartupSplash({ name: profile.name, avatarHtml: profileAvatar(profile), status: 'Sincronizando perfil…' });
          // Con la configuración guardada en el equipo no se espera a la copia de Telegram; si llega luego, se aplica.
          if (window._configPromise) {
            const hasLocal = await Promise.race([globalConfigLocalReady, sleepMs(1500).then(() => false)]);
            await Promise.race([window._configPromise.catch(() => {}), sleepMs(hasLocal ? 600 : 10000)]);
          }
          await Promise.race([
            syncProfileOnly(sync, profile),
            new Promise(r => setTimeout(r, 1200))
          ]);
          updateStartupSplash('Preparando tu inicio…');
          if (!TITLES_CACHE) await loadLocalLibraryCache();
          if ((!TITLES_CACHE || TITLES_CACHE.length === 0) && BG_LIBRARY_PROMISE && !BG_LIBRARY_DONE && BG_SCAN_PROMISE) {
            // Solo hasta tener los canales leídos; TMDB y carátulas continúan con la Home abierta
            hideStartupSplash({ immediate: true }); showLibraryLoadScreen(app, { firstRun: true, status: BG_LIBRARY_STATUS || 'Leyendo canales…' });
            WAITING_USER_SCREEN = true;
            await BG_SCAN_PROMISE;
            WAITING_USER_SCREEN = false;
          }
          if (isDevLogEnabled()) {
            startDevLogging({ getClient: () => tg.getClient(), peerOf: tg.peerOf, profile, sync });
          }
          // La Home se pinta debajo; la capa se va cuando sus portadas visibles han cargado (máx. 1,5 s)
          showHome(tg, sync, profile).catch(e => console.error(e)).finally(() => hideStartupSplash().finally(releaseHold));
        }
      });
    });
    document.getElementById('btn-add-profile')?.addEventListener('click', async () => {
      const name = await promptUI('Nombre del perfil', 'Ej: Papá, Niños…');
      if (!name) return showProfileSelector(tg, sync);
      const chosenAvatar = await pickAvatar({ name, current: null, title: 'Elige tu avatar', confirmLabel: 'Crear perfil' });
      if (chosenAvatar === null) return showProfileSelector(tg, sync);
      const cleanId = name
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const profileId = cleanId && cleanId !== 'perfil' && cleanId !== 'default'
        ? cleanId
        : `usr_${Date.now().toString(36)}`;
      const newProfile = {
        v: 1,
        profile: {
          id: profileId,
          name: name.trim(),
          avatar: chosenAvatar,
          age_limit: '+18',
          pin: null,
          is_kids: false,
          player: 'artplayer',
        },
        progress: {},
        recent: [],
        prefs: {},
      };
      showLoading('Creando perfil…');
      try {
        await sync.pushProfile(newProfile);
        await showProfileSelector(tg, sync);
      } catch (err) {
        showError(err?.message || String(err));
      }
    });
    document.getElementById('btn-logout')?.addEventListener('click', async () => {
      await tg.logout();
      initDpad();
      start();
    });
  };
  if (profiles && profiles.length > 0) {
    render(profiles);
  } else {
    showLoading('Cargando perfiles…');
  }

  // Temporizador de seguridad: si en 2500ms no han cargado perfiles remotos y la pantalla sigue vacía,
  // renderizar de inmediato para evitar que iPhone o conexiones lentas queden congelados
  const safetyTimer = setTimeout(() => {
    if (!isRendered) {
      render(profiles || []);
    }
  }, 2500);

  // Comprobar / actualizar perfiles remotos con timeout
  try {
    const remoteProfiles = await Promise.race([
      sync.listProfiles(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))
    ]);
    clearTimeout(safetyTimer);
    if (Array.isArray(remoteProfiles) && remoteProfiles.length > 0) {
      // Comparar con lo YA pintado (antes se comparaba con la caché, que listProfiles acaba de reescribir)
      const sig = list => JSON.stringify((list || []).map(p => ({ id: p.id, name: p.name, avatar: p.avatar })));
      const changedList = sig(remoteProfiles) !== sig(profiles);
      profiles = remoteProfiles;
      if (!isRendered || changedList) {
        render(profiles);
      }
    } else if (!isRendered) {
      render(profiles || []);
    }
  } catch (err) {
    clearTimeout(safetyTimer);
    console.warn('No se pudieron cargar perfiles remotos', err);
    if (!isRendered) {
      render(profiles || []);
    }
  }
}

// ---------- Arranque ----------
async function start() {
  setupTvPlatform();
  applyProfileScale(null);
  showLoading('Conectando con Telegram…');

  // Iniciar precarga de la biblioteca local de inmediato en paralelo con la conexión
  const localLibPreload = loadLocalLibraryCache().catch(() => {});
  const tg = createTelegramClient({
    promptPhone: () => promptPhoneUI(),
    promptCode: () => promptCodeUI(),
    promptPassword: () => promptUI('Contraseña 2FA', 'Tu contraseña', 'password'),
    promptApiCredentials: () => promptApiCredentialsUI(),
    onError: (err) => showError(err?.message || String(err)),
    onStatus: (text) => showLoading(text),
  });
  try {
    await tg.ready();
    await localLibPreload.catch(() => {});
    const sync = createTelegramSync({
      getClient: async () => {
        await tg.ready();
        return tg.getClient();
      },
      peerOf: tg.peerOf,
    });
    window.tg = tg;
    window.sync = sync;
    initLibraryIndex({ getClient: async () => { await tg.ready(); return tg.getClient(); }, peerOf: tg.peerOf, kv, libKey: LIB_KEY });
    initExternalIndex();
    initChannelRecheck({ getClient: async () => { await tg.ready(); return tg.getClient(); }, peerOf: tg.peerOf, kv, libKey: LIB_KEY, scanFiles,
      getChannels: () => CHANNELS_CACHE, onRemoved: (chId, ids) => { TITLES_CACHE = pruneTitles(TITLES_CACHE, chId, ids); persistTitlesMetadata(); } });
    initContextMenu({ tg, getTitles: () => TITLES_CACHE, getChannels: () => CHANNELS_CACHE, reloadHome: () => window.currentProfile && showHome(tg, sync, window.currentProfile, { reload: true, force: false }) });

    // Sincronizaciones en segundo plano
    const configPromise = loadGlobalConfig(sync).catch(e => console.warn('[config]', e));
    window._configPromise = configPromise;
    loadOverrides(sync).catch(e => console.warn('[overrides]', e));

    // Mostrar el selector de perfiles de inmediato
    await showProfileSelector(tg, sync);

    // Asegurar que la configuración (clave TMDB, etc.) esté lista antes de la comprobación
    await configPromise;
    startBackgroundLibraryCheck(tg);
  } catch (err) {
    console.error(err);
    showError(err?.message || String(err));
  }
}
hookConsole();
initDpad();
if (typeof document !== 'undefined') {
  registerProfileResync(() => (window.sync && window.currentProfile) ? syncProfileOnly(window.sync, window.currentProfile) : null);
  // Al publicar desde Administrador o enviar desde un canal externo: Novedades al día sin forzar nada (ambas skins)
  initUploadRefresh(async (targets) => {
    if (!window.tg) return;
    if (BG_LIBRARY_PROMISE && !BG_LIBRARY_DONE) await BG_LIBRARY_PROMISE.catch(() => {});
    BG_LIBRARY_PROMISE = null;
    return startBackgroundLibraryCheck(window.tg, { targets });
  });
}
start();
