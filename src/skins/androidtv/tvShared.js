// src/skins/androidtv/tvShared.js
// Piezas comunes de la skin Android TV: escape HTML, fondo de ondas, tarjetas y carátulas.
import { memoryCache, loadPoster } from '../../metadata/posterCache.js';
import { getTvWaves } from './tvSkinPrefs.js';
import { titleState } from '../../player/progress.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const titleName = (t) => t?.metadata?.name || t?.metadata?.title || t?.nombre || 'Sin título';

export function seedColor(seed) {
  let h = 0;
  for (let i = 0; i < (seed || '').length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}deg 35% 18%)`;
}

/** Fondo negro con ondas de color suaves (CSS puro; se apaga en Ajustes > Skin). */
export function wavesHtml() {
  return `<div class="tv-waves ${getTvWaves() ? '' : 'is-off'}" aria-hidden="true"><i></i><i></i><i></i><i></i></div>`;
}

function yearOf(t) {
  const d = t?.metadata?.date || t?.archivos?.[0]?.metadata?.date;
  return d ? String(d).slice(0, 4) : (t?.yearHint ? String(t.yearHint) : '');
}

export function cardSubtitle(t) {
  if (t?.tipo === 'serie') {
    const n = t.archivos?.length || 0;
    return [yearOf(t), n ? `${n} ${n === 1 ? 'episodio' : 'episodios'}` : ''].filter(Boolean).join(' · ');
  }
  if (t?.isSaga) {
    const n = t.archivos?.length || 0;
    return n ? `${n} películas` : 'Colección';
  }
  return yearOf(t);
}

/** Tarjeta de título (portada vertical o miniatura apaisada con `wide` y progreso). */
export function tvCardHtml(t, { rowId = '', wide = false, progress = null } = {}) {
  const url = wide ? (t?.metadata?.backdrop || t?.metadata?.poster) : t?.metadata?.poster;
  const name = titleName(t);
  // Solo se pone la imagen ya si está en memoria; el resto la pide hydrateCards cuando la tarjeta se acerca a la pantalla
  const src = url ? (memoryCache.get(url) || '') : '';
  let sub = cardSubtitle(t);
  let progressPct = 0;

  if (rowId === 'continue' && progress) {
    const st = titleState(t, progress);
    const nextFile = st.next || t?.archivos?.[0];
    const p = nextFile ? progress[nextFile.key] : null;
    if (p?.duration > 0 && p?.current_time > 0) {
      progressPct = Math.min(100, Math.max(0, Math.round((p.current_time / p.duration) * 100)));
    }
    if (t?.tipo === 'serie') {
      const epNum = nextFile?.metadata?.episode || nextFile?.numeroEpisodio;
      const seasonNum = nextFile?.metadata?.season || nextFile?.temporada || 1;
      const epLabel = epNum ? `T${seasonNum}·E${epNum}` : (nextFile?.label || 'Siguiente ep.');
      if (p?.duration > 0 && p?.current_time > 0) {
        const remMin = Math.max(1, Math.ceil((p.duration - p.current_time) / 60));
        sub = `${epLabel} · ${remMin} min restantes`;
      } else if (p?.current_time > 0) {
        sub = `${epLabel} · min ${Math.floor(p.current_time / 60)}`;
      } else {
        sub = `${epLabel} · Siguiente`;
      }
    } else {
      if (p?.duration > 0 && p?.current_time > 0) {
        const remMin = Math.max(1, Math.ceil((p.duration - p.current_time) / 60));
        sub = `${remMin} min restantes`;
      } else if (p?.current_time > 0) {
        sub = `min ${Math.floor(p.current_time / 60)}`;
      }
    }
  }

  return `
    <button type="button" class="tv-card ${wide ? 'tv-card--wide' : ''}" data-focusable data-title="${esc(t.id)}" data-row="${esc(rowId)}" data-tv-key="card-${esc(rowId)}-${esc(t.id)}">
      <span class="tv-card-poster" style="--pc:${seedColor((t.grupo || '') + (t.nombre || ''))}">
        ${url ? `<img class="tv-card-img" ${src ? `src="${esc(src)}" ` : ''}data-poster-url="${esc(url)}" alt="" decoding="async">` : ''}
        <span class="tv-card-fallback">${esc(name)}</span>
        ${progressPct > 0 ? `<span class="tv-card-progress" aria-hidden="true"><span class="tv-card-progress-fill" style="width:${progressPct}%"></span></span>` : ''}
      </span>
      <span class="tv-card-title">${esc(name)}</span>
      <span class="tv-card-sub">${esc(sub)}</span>
    </button>`;
}

function loadCardImage(img) {
  if (!img || img.dataset.tvLoaded) return;
  img.dataset.tvLoaded = '1';
  img.onerror = () => img.remove();
  const url = img.getAttribute('data-poster-url');
  if (url) loadPoster(img, url);
}

// Un único observador para todas las tarjetas de la skin: carga la carátula solo cuando la tarjeta
// está en pantalla o a punto de entrar (media pantalla de margen en horizontal, una fila en vertical).
let cardObserver = null;
function getCardObserver() {
  if (cardObserver || typeof IntersectionObserver === 'undefined') return cardObserver;
  cardObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      cardObserver.unobserve(entry.target);
      loadCardImage(entry.target);
    }
  }, { root: null, rootMargin: '40% 60% 40% 60%' });
  return cardObserver;
}

const AHEAD = 4; // carátulas que se adelantan a cada lado de la tarjeta enfocada

// Las filas horizontales recortan lo que queda fuera, y ahí el margen del observador no llega:
// se adelantan a mano las portadas vecinas de la tarjeta que recibe el foco.
function preloadAround(card) {
  const track = card?.parentElement;
  if (!track) return;
  const list = [...track.children];
  const idx = list.indexOf(card);
  for (let i = Math.max(0, idx - AHEAD); i <= Math.min(list.length - 1, idx + AHEAD); i++) {
    loadCardImage(list[i].querySelector('img.tv-card-img'));
  }
}

/** Carga con caché las carátulas de las tarjetas pintadas, solo las visibles o casi visibles. */
export function hydrateCards(root) {
  const obs = getCardObserver();
  root.querySelectorAll('img.tv-card-img').forEach(img => {
    if (img.dataset.tvLoaded) return;
    if (!obs) { loadCardImage(img); return; }
    obs.observe(img);
  });
  if (!root._tvPreloadBound) {
    root._tvPreloadBound = true;
    root.addEventListener('focusin', (e) => {
      const card = e.target?.closest?.('.tv-card');
      if (card) preloadAround(card);
    });
  }
}

/**
 * Pinta una lista larga de tarjetas por tandas: las primeras al momento y el resto a medida que
 * el usuario baja (un centinela al final pide la siguiente tanda). Devuelve una función para parar.
 */
export function renderCardsProgressive(gridEl, list, { rowId = '', batch = 48, onBatch = null } = {}) {
  let shown = 0;
  let sentinelObs = null;
  const sentinel = document.createElement('div');
  sentinel.className = 'tv-grid-sentinel';
  sentinel.setAttribute('aria-hidden', 'true');
  sentinel.style.cssText = 'width:100%;height:1px;grid-column:1/-1';
  const more = () => {
    if (shown >= list.length || !gridEl.isConnected) { sentinelObs?.disconnect(); sentinel.remove(); return; }
    const next = list.slice(shown, shown + batch);
    shown += next.length;
    const tmp = document.createElement('div');
    tmp.innerHTML = next.map(t => tvCardHtml(t, { rowId })).join('');
    const frag = document.createDocumentFragment();
    while (tmp.firstChild) frag.append(tmp.firstChild);
    gridEl.insertBefore(frag, sentinel.isConnected ? sentinel : null);
    hydrateCards(gridEl);
    onBatch?.(gridEl);
    if (shown >= list.length) { sentinelObs?.disconnect(); sentinel.remove(); }
  };
  gridEl.innerHTML = '';
  gridEl.append(sentinel);
  more();
  if (shown < list.length) {
    if (typeof IntersectionObserver !== 'undefined') {
      sentinelObs = new IntersectionObserver((entries) => { if (entries.some(e => e.isIntersecting)) more(); }, { root: null, rootMargin: '0px 0px 60% 0px' });
      sentinelObs.observe(sentinel);
    } else {
      while (shown < list.length) more();
    }
  }
  return () => { sentinelObs?.disconnect(); sentinelObs = null; };
}

/** Cambia la carátula de las tarjetas de un título cuando llega su identificación (TMDB) en segundo plano. */
export function updateTvCardPoster(title) {
  if (!title?.id || typeof document === 'undefined') return;
  const url = title.metadata?.poster;
  const name = titleName(title);
  document.querySelectorAll(`.tv-card[data-title="${CSS.escape(String(title.id))}"]`).forEach(card => {
    card._titleData = title;
    const titleEl = card.querySelector('.tv-card-title');
    if (titleEl && name) titleEl.textContent = name;
    const fallback = card.querySelector('.tv-card-fallback');
    if (fallback && name) fallback.textContent = name;
    if (!url && title.tipo === 'deporte') { card.querySelector('.tv-card-poster img.tv-card-img')?.remove(); return; } // portada quitada
    if (!url || card.classList.contains('tv-card--wide')) return;
    const poster = card.querySelector('.tv-card-poster');
    if (!poster) return;
    let img = poster.querySelector('img.tv-card-img');
    if (img && img.getAttribute('data-poster-url') === url) return;
    if (!img) {
      img = document.createElement('img');
      img.className = 'tv-card-img';
      img.alt = '';
      img.decoding = 'async';
      poster.prepend(img);
    }
    img.setAttribute('data-poster-url', url);
    delete img.dataset.tvLoaded;
    loadCardImage(img);
  });
}

/** Asocia cada tarjeta con su título y la acción al pulsarla. */
export function bindCards(root, titles, onOpen) {
  const byId = new Map(titles.map(t => [String(t.id), t]));
  root.querySelectorAll('.tv-card[data-title]').forEach(card => {
    const t = byId.get(String(card.dataset.title));
    if (!t) return;
    card._titleData = t;
    card.onclick = () => onOpen(t, card);
  });
}
