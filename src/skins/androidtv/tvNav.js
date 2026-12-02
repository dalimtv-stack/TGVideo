// src/skins/androidtv/tvNav.js
// Navegación con mando (D-pad) dentro de las pantallas de la skin Android TV.
// Se engancha en fase de captura al contenedor de la skin y marca el evento como gestionado,
// así el manejador global (ui/dpad.js) no interfiere. El carrusel conserva su propio control
// de izquierda/derecha/abajo; aquí solo se añade "arriba → botón Volver".
import { findNeighbor } from '../../ui/spatialNav.js';

const DIRS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

/** Enfoca un elemento y lo deja a la vista (filas horizontales centradas, portada arriba del todo). */
export function focusTv(el, { smooth = true } = {}) {
  if (!el) return;
  el.focus({ preventScroll: true });
  const behavior = smooth ? 'smooth' : 'auto';
  const scroller = el.closest('.tv-skin');
  if (el.closest('.tv-home-hero') || el.classList.contains('tv-profile') || el.classList.contains('tv-search-trigger')) {
    scroller?.scrollTo?.({ top: 0, behavior });
    return;
  }
  const track = el.closest('.tv-row-track');
  if (track) {
    const left = el.offsetLeft - (track.clientWidth - el.offsetWidth) / 2;
    track.scrollTo({ left: Math.max(0, left), behavior });
    const row = el.closest('.tv-row');
    row?.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
    return;
  }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior });
}

export function attachTvNav(root) {
  const onKey = (e) => {
    const dir = DIRS[e.key];
    if (!dir) return;
    const cur = document.activeElement;
    if (!cur || !root.contains(cur)) return;

    // Carrusel de portadas: izquierda/derecha/abajo las gestiona el propio carrusel
    if (cur.classList.contains('carousel-stage')) {
      if (dir !== 'up') return;
      e.preventDefault();
      e.stopPropagation();
      const chip = root.querySelector('.tv-sort-chip.is-active') || root.querySelector('.tv-sort-chip') || root.querySelector('.tv-back');
      focusTv(chip);
      return;
    }
    if (cur.closest('.carousel-view')) return; // botón Tráiler: lo gestiona el carrusel

    // Salto directo hacia abajo desde cabecera al carrusel
    if ((cur.classList.contains('tv-back') || cur.classList.contains('tv-sort-chip')) && dir === 'down') {
      const stage = root.querySelector('.carousel-stage');
      if (stage) {
        e.preventDefault();
        e.stopPropagation();
        stage.focus({ preventScroll: true });
        return;
      }
    }

    // Navegación en pantalla de búsqueda TV
    if (cur.id === 'tv-search-input') {
      if (dir === 'down') {
        const firstCard = root.querySelector('.tv-search-grid .tv-card');
        if (firstCard) { e.preventDefault(); e.stopPropagation(); focusTv(firstCard); return; }
      }
      if (dir === 'left') {
        const backBtn = root.querySelector('.tv-back');
        if (backBtn) { e.preventDefault(); e.stopPropagation(); focusTv(backBtn); return; }
      }
      if (dir === 'right') {
        const clearBtn = root.querySelector('#tv-search-clear');
        if (clearBtn && !clearBtn.hidden) { e.preventDefault(); e.stopPropagation(); focusTv(clearBtn); return; }
      }
    }
    if (cur.id === 'tv-search-clear') {
      if (dir === 'left') { e.preventDefault(); e.stopPropagation(); focusTv(root.querySelector('#tv-search-input')); return; }
      if (dir === 'down') {
        const firstCard = root.querySelector('.tv-search-grid .tv-card');
        if (firstCard) { e.preventDefault(); e.stopPropagation(); focusTv(firstCard); return; }
      }
    }
    if (cur.classList.contains('tv-back') && root.classList.contains('tv-search')) {
      if (dir === 'right' || dir === 'down') {
        e.preventDefault();
        e.stopPropagation();
        focusTv(root.querySelector('#tv-search-input'));
        return;
      }
    }
    if (cur.classList.contains('tv-card') && cur.closest('.tv-search-grid') && dir === 'up') {
      const grid = root.querySelector('.tv-search-grid');
      const neighbor = findNeighbor(root, cur, 'up');
      if (!neighbor || !grid.contains(neighbor)) {
        e.preventDefault();
        e.stopPropagation();
        focusTv(root.querySelector('#tv-search-input'));
        return;
      }
    }

    e.preventDefault();
    e.stopPropagation();
    const next = findNeighbor(root, cur, dir);
    if (next) focusTv(next);
  };
  root.addEventListener('keydown', onKey, true);
  return () => root.removeEventListener('keydown', onKey, true);
}
