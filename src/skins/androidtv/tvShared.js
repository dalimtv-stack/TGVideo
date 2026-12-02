// src/skins/androidtv/tvShared.js
// Piezas comunes de la skin Android TV: escape HTML, fondo de ondas, tarjetas y carátulas.
import { memoryCache, loadPoster } from '../../metadata/posterCache.js';
import { getTvWaves } from './tvSkinPrefs.js';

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

/** Tarjeta de título (portada vertical o miniatura apaisada con `wide`). */
export function tvCardHtml(t, { rowId = '', wide = false } = {}) {
  const url = wide ? (t.metadata?.backdrop || t.metadata?.poster) : t.metadata?.poster;
  const name = titleName(t);
  const src = url ? (memoryCache.get(url) || url) : '';
  return `
    <button type="button" class="tv-card ${wide ? 'tv-card--wide' : ''}" data-focusable data-title="${esc(t.id)}" data-row="${esc(rowId)}">
      <span class="tv-card-poster" style="--pc:${seedColor((t.grupo || '') + (t.nombre || ''))}">
        ${url ? `<img class="tv-card-img" src="${esc(src)}" data-poster-url="${esc(url)}" alt="" loading="lazy" decoding="async">` : ''}
        <span class="tv-card-fallback">${esc(name)}</span>
      </span>
      <span class="tv-card-title">${esc(name)}</span>
      <span class="tv-card-sub">${esc(cardSubtitle(t))}</span>
    </button>`;
}

/** Carga con caché las carátulas de las tarjetas ya pintadas. */
export function hydrateCards(root) {
  root.querySelectorAll('img.tv-card-img').forEach(img => {
    img.onerror = () => img.remove();
    const url = img.getAttribute('data-poster-url');
    if (url) loadPoster(img, url);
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
