// src/skins/androidtv/tvSearch.js
// Pantalla de búsqueda dedicada para la skin Android TV.
import { filterTitles } from '../../ui/searchView.js';
import { esc, wavesHtml, tvCardHtml, hydrateCards, bindCards } from './tvShared.js';
import { attachTvNav } from './tvNav.js';

export function renderTvSearch(app, ctx) {
  const { tg, sync, profile, titles, libraryViews } = ctx;
  let currentQuery = '';

  app.innerHTML = `
    <div class="screen home-screen tv-skin tv-search" data-tv-screen="search">
      ${wavesHtml()}
      <header class="tv-search-header">
        <button type="button" class="tv-back" data-focusable data-tv-key="back" aria-label="Volver a inicio">‹</button>
        <div class="tv-search-bar" role="search">
          <span class="tv-search-bar-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
          </span>
          <input type="search" class="tv-search-input" data-focusable id="tv-search-input"
            placeholder="Buscar película, serie, actor, director o año…" autocomplete="off"
            enterkeyhint="search" aria-label="Buscar en la biblioteca">
          <button type="button" class="tv-search-clear" data-focusable id="tv-search-clear" aria-label="Borrar búsqueda" hidden>✕</button>
        </div>
      </header>
      <div class="tv-search-body">
        <p class="tv-search-status" id="tv-search-status">Escribe con el teclado para buscar en toda tu biblioteca.</p>
        <div class="tv-search-grid" id="tv-search-grid"></div>
      </div>
    </div>`;

  const root = app.querySelector('.tv-skin');
  attachTvNav(root);

  const goHome = () => ctx.showHome(tg, sync, profile, { fast: true, selectedSection: 'inicio' });
  root.querySelector('.tv-back').onclick = goHome;

  const input = root.querySelector('#tv-search-input');
  const clearBtn = root.querySelector('#tv-search-clear');
  const statusEl = root.querySelector('#tv-search-status');
  const gridEl = root.querySelector('#tv-search-grid');

  function doSearch(q) {
    currentQuery = q.trim();
    clearBtn.hidden = !currentQuery;
    if (!currentQuery) {
      statusEl.textContent = 'Escribe con el teclado para buscar en toda tu biblioteca.';
      gridEl.innerHTML = '';
      return;
    }
    const results = filterTitles(titles, currentQuery);
    if (!results.length) {
      statusEl.textContent = `No se encontraron resultados para "${currentQuery}".`;
      gridEl.innerHTML = `<div class="tv-empty"><h2>Sin resultados</h2><p>Prueba con otras palabras, título original, director o año.</p></div>`;
      return;
    }
    statusEl.textContent = `${results.length} ${results.length === 1 ? 'resultado encontrado' : 'resultados encontrados'}:`;
    gridEl.innerHTML = results.map(t => tvCardHtml(t, { rowId: 'search' })).join('');
    hydrateCards(gridEl);
    bindCards(gridEl, titles, (t, card) => libraryViews.showDetail(tg, sync, profile, t, {
      fromRowId: 'search',
      fromCardIndex: [...card.parentElement.children].indexOf(card) + 1,
    }));
  }

  input.addEventListener('input', () => doSearch(input.value));
  clearBtn.onclick = () => {
    input.value = '';
    doSearch('');
    input.focus();
  };

  setTimeout(() => {
    input.focus({ preventScroll: true });
  }, 70);
}
