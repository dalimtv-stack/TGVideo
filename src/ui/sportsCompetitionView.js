// src/ui/sportsCompetitionView.js
// Pantalla de una competición («Mundial 2026»): sus partidos en un carrusel, igual que las series.
// En la skin predeterminada se puede cambiar a cuadrícula (se recuerda por perfil); en la skin
// Android TV siempre es carrusel. Al elegir un partido se abre su ficha normal con sus partes
// (1ª parte, 2ª parte…). «Todos los vídeos» abre la ficha clásica de la competición con todo.
// La abre libraryViews.showDetail() al entrar en una ficha deportiva.
import { buildMatchTitles } from '../sports/sportsMatches.js';
import { mountCarousel, destroyCarousel } from './carouselView.js';
import { isTvSkinActive } from '../skins/androidtv/tvSkinPrefs.js';
import { wavesHtml } from '../skins/androidtv/tvShared.js';
import { attachTvNav, focusTv } from '../skins/androidtv/tvNav.js';

const VIEW_KEY = (profileId) => `tg_view_${profileId}_sports_competition`;
const getView = (profileId) => { try { return localStorage.getItem(VIEW_KEY(profileId)) === 'grid' ? 'grid' : 'posters'; } catch (_) { return 'posters'; } };
const setView = (profileId, v) => { try { localStorage.setItem(VIEW_KEY(profileId), v); } catch (_) {} };

/**
 * @param {object} o
 * @param {object} o.deps        { showScreen, setBackHandler, esc, cardHtml, loadPoster, applyImagePrefs, loadProgress, applyProfileScale }
 * @param {object} o.profile
 * @param {object} o.title       ficha de la competición
 * @param {() => void} o.back    vuelve a donde se abrió la competición
 * @param {(match: object, reopen: () => void) => void} o.openMatch
 * @param {(reopen: () => void) => void} o.openAll
 * @param {string|null} [o.initialId]  partido que queda seleccionado (al volver de su ficha)
 * @returns {boolean} false si la competición no tiene vídeos (se usa la ficha clásica)
 */
export function showCompetitionView({ deps, profile, title: t, back, openMatch, openAll, initialId = null }) {
  const matches = buildMatchTitles(t);
  if (!matches.length) return false;
  const { showScreen, setBackHandler, esc, cardHtml, loadPoster, applyImagePrefs, loadProgress, applyProfileScale } = deps;
  for (const m of matches) { try { applyImagePrefs(m, profile); } catch (_) {} }

  const reopen = (id) => () => showCompetitionView({ deps, profile, title: t, back, openMatch, openAll, initialId: id });
  const open = (m) => { if (m) { destroyCarousel(); openMatch(m, reopen(m.id)); } };
  const goBack = () => { destroyCarousel(); back(); };
  const name = t.metadata?.name || t.nombre || 'Competición';
  const count = `${matches.length} ${matches.length === 1 ? 'partido' : 'partidos'}`;
  applyProfileScale?.(profile);
  setBackHandler(goBack);

  // ── Skin Android TV: mismo aspecto que sus pestañas de categoría ──
  if (isTvSkinActive()) {
    showScreen(`
      <div class="screen home-screen tv-skin tv-category sports-comp-screen" data-tv-screen="sports-competition">
        ${wavesHtml()}
        <header class="tv-cat-header">
          <button type="button" class="tv-back" data-focusable data-tv-key="back" aria-label="Volver">‹</button>
          <div class="tv-cat-title">${esc(name)} <span class="sports-comp-count">· ${esc(count)}</span></div>
          <div class="tv-sort-chips" role="group" aria-label="Opciones">
            <button type="button" class="tv-sort-chip" data-focusable id="sc-all">Todos los vídeos</button>
          </div>
        </header>
        <div class="tv-cat-host" id="sc-host"></div>
      </div>`);
    const root = document.querySelector('.sports-comp-screen');
    attachTvNav(root);
    root.querySelector('.tv-back').onclick = goBack;
    root.querySelector('#sc-all').onclick = () => { destroyCarousel(); openAll(reopen(initialId)); };
    mountCarousel(root.querySelector('#sc-host'), { items: matches, mode: 'posters', initialId, allTitles: matches, onOpen: open });
    setTimeout(() => {
      const stage = root.querySelector('.carousel-stage');
      if (stage) stage.focus({ preventScroll: true }); else focusTv(root.querySelector('.tv-back'));
    }, 80);
    return true;
  }

  // ── Skin predeterminada: carrusel o cuadrícula ──
  const view = getView(profile.id);
  const carousel = view !== 'grid';
  const progress = loadProgress(profile.id);
  showScreen(`
    <div class="screen home-screen sports-comp-screen ${carousel ? 'home-screen--carousel' : ''}">
      <header class="home-header sports-comp-header ${carousel ? 'home-header--carousel' : ''}">
        <button class="btn-icon" data-focusable id="sc-back" title="Volver" aria-label="Volver">←</button>
        <div class="sports-comp-heading"><h1>${esc(name)}</h1><span class="sports-comp-count">${esc(count)}</span></div>
        <div class="category-views-bar" role="group" aria-label="Modo de vista">
          <span class="category-views-label">Vista:</span>
          <button type="button" class="category-view-btn" data-focusable id="sc-view" aria-label="Cambiar vista, actual: ${carousel ? 'Carrusel' : 'Cuadrícula'}">${carousel ? 'Carrusel' : 'Cuadrícula'}</button>
        </div>
        <button type="button" class="btn btn-secondary" data-focusable id="sc-all">Todos los vídeos</button>
      </header>
      <main class="home-main ${carousel ? 'home-main--carousel' : ''}">
        <section class="category-view ${carousel ? 'category-view--carousel' : 'category-view--grid'}" aria-label="${esc(name)}">
          ${carousel ? '<div class="carousel-host" id="sc-host"></div>' : `<div class="category-grid">${matches.map(m => cardHtml(m, progress)).join('')}</div>`}
        </section>
      </main>
    </div>`);
  const root = document.querySelector('.sports-comp-screen');
  root.querySelector('#sc-back').onclick = goBack;
  root.querySelector('#sc-all').onclick = () => { destroyCarousel(); openAll(reopen(initialId)); };
  root.querySelector('#sc-view').onclick = () => {
    setView(profile.id, carousel ? 'grid' : 'posters');
    destroyCarousel();
    showCompetitionView({ deps, profile, title: t, back, openMatch, openAll, initialId });
    setTimeout(() => document.getElementById('sc-view')?.focus({ preventScroll: true }), 60);
  };

  if (carousel) {
    mountCarousel(root.querySelector('#sc-host'), { items: matches, mode: 'posters', initialId, allTitles: matches, onOpen: open });
    const stage = root.querySelector('.carousel-stage');
    // Arriba desde el carrusel: a la cabecera (aquí no hay pestañas a las que subir)
    stage?.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp') return;
      e.preventDefault();
      root.querySelector('#sc-view')?.focus({ preventScroll: true });
    });
    setTimeout(() => stage?.focus({ preventScroll: true }), 80);
    return true;
  }

  const byId = new Map(matches.map(m => [String(m.id), m]));
  root.querySelectorAll('.category-grid .lib-card[data-title]').forEach(card => {
    const m = byId.get(String(card.dataset.title));
    if (!m) return;
    card._titleData = m;
    card.onclick = () => open(m);
  });
  root.querySelectorAll('.lib-card-poster img.poster-image').forEach(img => {
    const url = img.getAttribute('data-poster-url') || img.getAttribute('src');
    if (url) loadPoster(img, url);
  });
  const focusCard = (initialId && root.querySelector(`.lib-card[data-title="${CSS.escape(String(initialId))}"]`)) || root.querySelector('.category-grid .lib-card');
  setTimeout(() => focusCard?.focus({ preventScroll: false }), 60);
  return true;
}
