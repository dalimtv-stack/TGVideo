// src/skins/androidtv/tvSkin.js
// Skin opcional "Android TV": inicio con cuatro botones grandes (Películas, Series, Colecciones,
// Deportes) con contador de novedades, y cada categoría en carrusel de portadas.
// Reutiliza los datos ya procesados por la home predeterminada (títulos, filas de Novedades) y el
// carrusel de ui/carouselView.js, de modo que la lógica de biblioteca no se duplica.
import { mountCarousel, destroyCarousel } from '../../ui/carouselView.js';
import { profileAvatar } from '../../ui/settings.js';
import { getCachedEvents, fetchTodayEvents } from '../../sports/eventsSources.js';
import { eventStatus } from '../../sports/eventsParser.js';
import { countNews, markSectionSeen, badgeText, uploadMs } from './tvSkinPrefs.js';
import { esc, wavesHtml, tvCardHtml, hydrateCards, bindCards } from './tvShared.js';
import { attachTvNav, focusTv } from './tvNav.js';
import { renderTvSports } from './tvSports.js';

export const TV_SECTIONS = [
  { id: 'peliculas', label: 'Películas' },
  { id: 'series', label: 'Series' },
  { id: 'colecciones', label: 'Colecciones' },
  { id: 'deportes', label: 'Deportes' },
];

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
 *                       focusRowId, libraryViews, showHome, openProfileMenu }
 */
export function renderTvSkin(ctx) {
  const app = document.getElementById('app');
  if (!app) return;
  const prevKey = document.activeElement?.closest?.('.tv-skin') ? document.activeElement.dataset.tvKey : null;
  destroyCarousel();
  document.documentElement.classList.add('skin-androidtv');
  const section = TV_SECTIONS.find(s => s.id === ctx.selectedSection);
  if (!section) return renderTvHome(app, ctx, prevKey);
  markSectionSeen(ctx.profile.id, section.id, section.id === 'deportes' ? liveEventsNow() : []);
  if (section.id === 'deportes') return renderTvSports(app, ctx, itemsOf(ctx.sectionDefs, 'deportes'));
  return renderTvCategory(app, ctx, section);
}

/** Quita la marca global de la skin (al volver a la predeterminada). */
export function clearTvSkinMarker() {
  document.documentElement.classList.remove('skin-androidtv');
}

function renderTvHome(app, ctx, prevKey) {
  const { profile, sectionDefs, rows, showHome, tg, sync } = ctx;
  const live = liveEventsNow();
  const menuHtml = TV_SECTIONS.map(s => {
    const n = countNews(profile.id, s.id, itemsOf(sectionDefs, s.id), s.id === 'deportes' ? live : []);
    return `<button type="button" class="tv-menu-btn" data-focusable data-section="${s.id}" data-tv-key="sec-${s.id}">
        <span class="tv-menu-label">${s.label}</span>
        <span class="tv-badge" data-badge="${s.id}" ${n ? '' : 'hidden'}>${badgeText(n)}</span>
      </button>`;
  }).join('');
  const newsRows = NEWS_ROW_IDS.map(id => rows.find(r => r.id === id)).filter(r => r?.items?.length);
  const rowsHtml = newsRows.map(r => `
      <section class="tv-row" data-row-id="${r.id}">
        <h2 class="tv-row-title">${esc(NEWS_ROW_LABELS[r.id])}</h2>
        <div class="tv-row-track">${r.items.map(t => tvCardHtml(t, { rowId: r.id })).join('')}</div>
      </section>`).join('');

  app.innerHTML = `
    <div class="screen home-screen tv-skin tv-home" data-tv-screen="home">
      ${wavesHtml()}
      <button type="button" class="tv-profile" data-focusable data-tv-key="profile" aria-label="Perfil y ajustes: ${esc(profile.name)}">
        <span class="avatar small">${profileAvatar(profile)}</span>
      </button>
      <section class="tv-home-hero">
        <nav class="tv-menu" aria-label="Categorías">${menuHtml}</nav>
        ${newsRows.length ? '<div class="tv-hint" aria-hidden="true"><span>⌄</span>Novedades</div>' : ''}
      </section>
      ${newsRows.length ? `<section class="tv-home-news">${rowsHtml}</section>` : ''}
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

function renderTvCategory(app, ctx, section) {
  const { profile, tg, sync } = ctx;
  // Primero las últimas subidas
  const items = [...itemsOf(ctx.sectionDefs, section.id)].sort((a, b) => uploadMs(b) - uploadMs(a));
  app.innerHTML = `
    <div class="screen home-screen tv-skin tv-category" data-tv-screen="${section.id}">
      ${wavesHtml()}
      <header class="tv-cat-header">
        <button type="button" class="tv-back" data-focusable data-tv-key="back" aria-label="Volver">‹</button>
        <div class="tv-cat-title">${esc(section.label)} <span>· Últimas subidas</span></div>
      </header>
      <div class="tv-cat-host" id="tv-carousel-host">
        ${items.length ? '' : `<div class="tv-empty"><h2>Aún no hay ${esc(section.label.toLowerCase())}</h2><p>Cuando subas contenido a tus canales aparecerá aquí.</p></div>`}
      </div>
    </div>`;
  const root = app.querySelector('.tv-skin');
  attachTvNav(root);
  const goHome = () => { destroyCarousel(); ctx.showHome(tg, sync, profile, { fast: true, selectedSection: 'inicio' }); };
  root.querySelector('.tv-back').onclick = goHome;
  if (!items.length) { setTimeout(() => focusTv(root.querySelector('.tv-back'), { smooth: false }), 60); return; }
  mountCarousel(root.querySelector('#tv-carousel-host'), {
    items,
    mode: 'posters',
    initialId: ctx.focusTitleId,
    allTitles: ctx.titles,
    onOpen: (t) => { if (t) ctx.libraryViews.showDetail(tg, sync, profile, t); },
  });
  setTimeout(() => root.querySelector('.carousel-stage')?.focus({ preventScroll: true }), 80);
}
