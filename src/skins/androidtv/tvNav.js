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
  if (el.closest('.tv-home-hero') || el.classList.contains('tv-profile')) {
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
      focusTv(root.querySelector('.tv-back'));
      return;
    }
    if (cur.closest('.carousel-view')) return; // botón Tráiler: lo gestiona el carrusel

    e.preventDefault();
    e.stopPropagation();
    if (cur.classList.contains('tv-back') && dir === 'down') {
      const stage = root.querySelector('.carousel-stage');
      if (stage) { stage.focus({ preventScroll: true }); return; }
    }
    const next = findNeighbor(root, cur, dir);
    if (next) focusTv(next);
  };
  root.addEventListener('keydown', onKey, true);
  return () => root.removeEventListener('keydown', onKey, true);
}
