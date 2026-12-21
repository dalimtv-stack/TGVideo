// src/skins/androidtv/tvSkin.js
// Skin opcional "Android TV": inicio con cuatro botones grandes (Películas, Series, Colecciones,
// Deportes) con contador de novedades, y cada categoría en carrusel de portadas.
// Reutiliza los datos ya procesados por la home predeterminada (títulos, filas de Novedades) y el
// carrusel de ui/carouselView.js, de modo que la lógica de biblioteca no se duplica.
import { mountCarousel, destroyCarousel } from '../../ui/carouselView.js';
import { profileAvatar } from '../../ui/settings.js';
import { getCachedEvents, fetchTodayEvents } from '../../sports/eventsSources.js';
import { eventStatus } from '../../sports/eventsParser.js';
import { loadProgress } from '../../player/progress.js';
import { applyDevicePixelZoom } from '../../core/platform.js';
import { countNews, markSectionSeen, badgeText, uploadMs } from './tvSkinPrefs.js';
import { esc, wavesHtml, tvCardHtml, hydrateCards, bindCards, titleName } from './tvShared.js';
export { updateTvCardPoster } from './tvShared.js';
import { attachTvNav, focusTv } from './tvNav.js';
import { renderTvSports } from './tvSports.js';
import { renderTvSearch } from './tvSearch.js';
import { setTvHomeContext, tvUpdateAvailable } from './tvLive.js';
export { updateTvContinueRow } from './tvLive.js';

export const TV_SECTIONS = [
  { id: 'peliculas', label: 'Películas' },
  { id: 'series', label: 'Series' },
  { id: 'colecciones', label: 'Colecciones' },
  { id: 'deportes', label: 'Deportes' },
];

// Favoritos: se abre con la estrella de arriba (junto a Buscar) y se ve como Películas o Series
const FAV_SECTION = { id: 'favoritos', label: 'Favoritos' };

const NEWS_ROW_IDS = ['new-movies', 'new-series'];
const NEWS_ROW_LABELS = { 'new-movies': 'Novedades en Películas', 'new-series': 'Novedades en Series' };
let eventsRefreshStarted = false;

export function liveEventsNow() {
  const events = getCachedEvents()?.events || [];
  const now = new Date();
  return events.filter(ev => eventStatus(ev, now) === 'live');
}

const itemsOf = (sectionDefs, id) => sectionDefs.find(s => s.id === id)?.items || [];

/**
 * Punto de entrada desde showHome() cuando la skin Android TV está activa en este dispositivo.
 * @param {object} ctx { tg, sync, profile, titles, sectionDefs, rows, selectedSection, focusTitleId,
 *                       focusRowId, libraryViews, showHome, openProfileMenu, openUpdateDialog }
 */
export function renderTvSkin(ctx) {
  const app = document.getElementById('app');
  if (!app) return;
  const prevKey = document.activeElement?.closest?.('.tv-skin') ? document.activeElement.dataset.tvKey : null;
  destroyCarousel();
  document.documentElement.classList.add('skin-androidtv');
  // En Android TV la skin usa unidades de televisión nativas (vh, vw, clamp); no debe aplicarse zoom
  document.documentElement.style.zoom = '';
  if (ctx.selectedSection === 'buscar') return renderTvSearch(app, ctx);
  if (ctx.selectedSection === FAV_SECTION.id) return renderTvCategory(app, ctx, FAV_SECTION);
  const section = TV_SECTIONS.find(s => s.id === ctx.selectedSection);
  if (!section) return renderTvHome(app, ctx, prevKey);
  markSectionSeen(ctx.profile.id, section.id, section.id === 'deportes' ? liveEventsNow() : []);
  if (section.id === 'deportes') return renderTvSports(app, ctx, itemsOf(ctx.sectionDefs, 'deportes'));
  return renderTvCategory(app, ctx, section);
}

/** Quita la marca global de la skin (al volver a la predeterminada). */
export function clearTvSkinMarker() {
  document.documentElement.classList.remove('skin-androidtv');
  applyDevicePixelZoom();
}

function renderTvHome(app, ctx, prevKey) {
  const { profile, sectionDefs, rows, showHome, tg, sync } = ctx;
  const live = liveEventsNow();
  const progress = loadProgress(profile.id);

  const menuHtml = TV_SECTIONS.map(s => {
    const n = countNews(profile.id, s.id, itemsOf(sectionDefs, s.id), s.id === 'deportes' ? live : []);
    return `<button type="button" class="tv-menu-btn" data-focusable data-section="${s.id}" data-tv-key="sec-${s.id}">
        <span class="tv-menu-label">${s.label}</span>
        <span class="tv-badge" data-badge="${s.id}" ${n ? '' : 'hidden'}>${badgeText(n)}</span>
      </button>`;
  }).join('');

  // Seguir viendo encima de las novedades
  const continueRow = rows.find(r => r.id === 'continue');
  const newsRows = NEWS_ROW_IDS.map(id => rows.find(r => r.id === id)).filter(r => r?.items?.length);
  const homeRows = [
    ...(continueRow?.items?.length ? [{ id: 'continue', label: 'Seguir viendo', items: continueRow.items, wide: true }] : []),
    ...newsRows.map(r => ({ id: r.id, label: NEWS_ROW_LABELS[r.id] || r.title, items: r.items, wide: false }))
  ];

  const rowsHtml = homeRows.map(r => `
      <section class="tv-row ${r.id === 'continue' ? 'tv-row--continue' : ''}" data-row-id="${r.id}">
        <h2 class="tv-row-title">${esc(r.label)}</h2>
        <div class="tv-row-track">${r.items.map(t => tvCardHtml(t, { rowId: r.id, wide: r.wide, progress })).join('')}</div>
      </section>`).join('');

  app.innerHTML = `
    <div class="screen home-screen tv-skin tv-home" data-tv-screen="home">
      ${wavesHtml()}
      <button type="button" class="tv-search-trigger" data-focusable data-tv-key="search" aria-label="Buscar en la biblioteca">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="8"></circle>
          <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
      </button>
      <button type="button" class="tv-fav-trigger" data-focusable data-tv-key="favorites" aria-label="Favoritos">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
          <polygon points="12 2.8 14.85 8.6 21.2 9.5 16.6 14 17.7 20.3 12 17.3 6.3 20.3 7.4 14 2.8 9.5 9.15 8.6"></polygon>
        </svg>
      </button>
      <button type="button" class="tv-refresh-trigger" data-focusable data-tv-key="refresh" aria-label="Actualizar videoteca" title="Actualizar videoteca">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20 11a8 8 0 1 0-2.3 5.7"></path>
          <polyline points="20 4 20 11 13 11"></polyline>
        </svg>
      </button>
      <button type="button" class="tv-profile" data-focusable data-tv-key="profile" aria-label="Perfil y ajustes: ${esc(profile.name)}">
        <span class="avatar small">${profileAvatar(profile)}</span>
        <span class="profile-update-dot tv-update-dot" ${tvUpdateAvailable() ? '' : 'hidden'} title="Nueva versión disponible"></span>
      </button>
      <section class="tv-home-hero">
        <nav class="tv-menu" aria-label="Categorías">${menuHtml}</nav>
        ${homeRows.length ? `<div class="tv-hint" aria-hidden="true"><span>⌄</span>${esc(homeRows[0].label)}</div>` : ''}
      </section>
      ${homeRows.length ? `<section class="tv-home-news">${rowsHtml}</section>` : ''}
    </div>`;

  const root = app.querySelector('.tv-skin');
  attachTvNav(root);
  hydrateCards(root);
  bindCards(root, ctx.titles, (t, card) => ctx.libraryViews.showDetail(tg, sync, profile, t, {
    fromRowId: card.dataset.row,
    fromCardIndex: [...card.parentElement.children].indexOf(card) + 1,
  }));
  root.querySelectorAll('.tv-menu-btn').forEach(btn => {
    btn.onclick = () => showHome(tg, sync, profile, { fast: true, selectedSection: btn.dataset.section });
  });
  root.querySelector('.tv-profile').onclick = () => ctx.openProfileMenu();
  // v0.9.95: Actualizar videoteca (mismo diálogo que el botón ↻ de la skin predeterminada)
  const refreshBtn = root.querySelector('.tv-refresh-trigger');
  if (ctx.openUpdateDialog) refreshBtn.onclick = () => ctx.openUpdateDialog();
  else refreshBtn.remove();
  root.querySelector('.tv-search-trigger').onclick = () => renderTvSearch(app, ctx);
  root.querySelector('.tv-fav-trigger').onclick = () => showHome(tg, sync, profile, { fast: true, selectedSection: FAV_SECTION.id });

  // Cambios que llegan de otros equipos con esta pantalla abierta (sin repintarla entera)
  const recount = () => {
    const liveNow = liveEventsNow();
    for (const s of TV_SECTIONS) {
      const badge = root.querySelector(`.tv-badge[data-badge="${s.id}"]`);
      if (!badge) continue;
      const n = countNews(profile.id, s.id, itemsOf(sectionDefs, s.id), s.id === 'deportes' ? liveNow : []);
      badge.textContent = badgeText(n);
      badge.hidden = !n;
    }
  };
  setTvHomeContext(ctx, { recount, continueItems: continueRow?.items || [], progress });

  // Eventos en directo para el contador de Deportes (una vez por sesión, sin bloquear)
  if (!eventsRefreshStarted && tg) {
    eventsRefreshStarted = true;
    fetchTodayEvents(tg, { force: false }).then(() => {
      const badge = document.querySelector('.tv-home .tv-badge[data-badge="deportes"]');
      if (!badge) return;
      const n = countNews(profile.id, 'deportes', itemsOf(sectionDefs, 'deportes'), liveEventsNow());
      badge.textContent = badgeText(n);
      badge.hidden = !n;
    }).catch(err => console.warn('[tvSkin] No se pudieron leer los eventos de hoy:', err));
  }

  setTimeout(() => {
    let el = null;
    if (ctx.focusRowId && ctx.focusTitleId) {
      el = root.querySelector(`.tv-row[data-row-id="${CSS.escape(String(ctx.focusRowId))}"] .tv-card[data-title="${CSS.escape(String(ctx.focusTitleId))}"]`);
    }
    if (!el && prevKey) el = root.querySelector(`[data-tv-key="${CSS.escape(prevKey)}"]`);
    el ||= root.querySelector('.tv-menu-btn');
    focusTv(el, { smooth: false });
  }, 60);
}

// Dirección por defecto al elegir un criterio: Nombre A-Z, el resto de mayor a menor (lo más nuevo / mejor primero)
const DEFAULT_SORT_DIR = { subida: 'desc', fecha: 'desc', nombre: 'asc', puntuacion: 'desc' };

// Fecha de estreno completa (AAAA-MM-DD) para ordenar; si solo hay año, vale el año
function releaseKey(t) {
  const m = t?.metadata || {};
  const raw = m.date || m.release_date || m.first_air_date || m.year || t?.yearHint || '';
  return String(raw || '').trim();
}
// Misma nota que muestra la app: IMDb primero y la de TMDB como respaldo
function ratingOf(t) {
  const m = t?.metadata || {};
  return Number(m.imdbRating ?? m.rating ?? m.voteAverage ?? m.vote_average) || 0;
}

function sortCategoryItems(items, sortKey, dir = DEFAULT_SORT_DIR[sortKey] || 'desc') {
  const mult = dir === 'asc' ? 1 : -1;
  const byName = (a, b) => titleName(a).localeCompare(titleName(b), 'es', { sensitivity: 'base', numeric: true });
  const copy = [...items];
  if (sortKey === 'fecha') {
    return copy.sort((a, b) => {
      const da = releaseKey(a), db = releaseKey(b);
      if (da && !db) return -1; // los que no tienen fecha, siempre al final
      if (!da && db) return 1;
      return (da.localeCompare(db) * mult) || byName(a, b);
    });
  }
  if (sortKey === 'nombre') return copy.sort((a, b) => byName(a, b) * mult);
  if (sortKey === 'puntuacion') {
    return copy.sort((a, b) => {
      const ra = ratingOf(a), rb = ratingOf(b);
      if (ra && !rb) return -1; // sin nota, al final
      if (!ra && rb) return 1;
      return ((ra - rb) * mult) || byName(a, b);
    });
  }
  return copy.sort((a, b) => ((uploadMs(a) - uploadMs(b)) * mult) || byName(a, b));
}

const SORT_LABELS = { subida: 'Subida', fecha: 'Fecha', nombre: 'Nombre', puntuacion: 'Puntuación' };
const sortChipText = (key, active, dir) => `${SORT_LABELS[key]}${active ? (dir === 'asc' ? ' ↑' : ' ↓') : ''}`;

function renderTvCategory(app, ctx, section) {
  const { profile, tg, sync } = ctx;
  const rawItems = itemsOf(ctx.sectionDefs, section.id);
  let currentSort = 'subida';
  let currentDir = DEFAULT_SORT_DIR.subida;
  let items = sortCategoryItems(rawItems, currentSort, currentDir);

  app.innerHTML = `
    <div class="screen home-screen tv-skin tv-category" data-tv-screen="${section.id}">
      ${wavesHtml()}
      <header class="tv-cat-header">
        <button type="button" class="tv-back" data-focusable data-tv-key="back" aria-label="Volver">‹</button>
        <div class="tv-cat-title">${esc(section.label)}</div>
        <div class="tv-sort-chips" role="group" aria-label="Ordenar contenido">
          ${Object.keys(SORT_LABELS).map(key => `<button type="button" class="tv-sort-chip ${key === currentSort ? 'is-active' : ''}" data-focusable data-sort="${key}" aria-pressed="${key === currentSort}">${sortChipText(key, key === currentSort, currentDir)}</button>`).join('')}
        </div>
      </header>
      <div class="tv-cat-host" id="tv-carousel-host">
        ${items.length ? '' : `<div class="tv-empty"><h2>Aún no hay ${esc(section.label.toLowerCase())}</h2><p>${section.id === FAV_SECTION.id ? 'Marca títulos como favoritos y aparecerán aquí.' : 'Cuando subas contenido a tus canales aparecerá aquí.'}</p></div>`}
      </div>
    </div>`;

  const root = app.querySelector('.tv-skin');
  attachTvNav(root);

  const goHome = () => { destroyCarousel(); ctx.showHome(tg, sync, profile, { fast: true, selectedSection: 'inicio' }); };
  root.querySelector('.tv-back').onclick = goHome;

  const host = root.querySelector('#tv-carousel-host');

  const mountCurrentCarousel = (itemList, initialId = null) => {
    if (!itemList.length) return;
    destroyCarousel();
    mountCarousel(host, {
      items: itemList,
      mode: 'posters',
      initialId,
      allTitles: ctx.titles,
      onOpen: (t) => { if (t) ctx.libraryViews.showDetail(tg, sync, profile, t); },
    });
  };

  root.querySelectorAll('.tv-sort-chip').forEach(chip => {
    chip.onclick = () => {
      const sortKey = chip.dataset.sort;
      // Pulsar el criterio que ya está activo invierte el orden (ascendente ⇄ descendente)
      if (sortKey === currentSort) currentDir = currentDir === 'asc' ? 'desc' : 'asc';
      else { currentSort = sortKey; currentDir = DEFAULT_SORT_DIR[sortKey] || 'desc'; }
      root.querySelectorAll('.tv-sort-chip').forEach(c => {
        const active = c.dataset.sort === currentSort;
        c.classList.toggle('is-active', active);
        c.setAttribute('aria-pressed', active ? 'true' : 'false');
        c.textContent = sortChipText(c.dataset.sort, active, currentDir);
      });
      items = sortCategoryItems(rawItems, currentSort, currentDir);
      mountCurrentCarousel(items);
      chip.focus({ preventScroll: true }); // el foco se queda en el botón para poder volver a pulsarlo
    };
  });

  if (!items.length) { setTimeout(() => focusTv(root.querySelector('.tv-back'), { smooth: false }), 60); return; }
  mountCurrentCarousel(items, ctx.focusTitleId);
  setTimeout(() => root.querySelector('.carousel-stage')?.focus({ preventScroll: true }), 80);
}
