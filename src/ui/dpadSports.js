// src/ui/dpadSports.js
// Navegación con mando de la sección "Eventos" de la pestaña Deportes
// (tarjeta Eventos + botón Fuentes + botón Borrar). Separado de dpad.js para mantenerlo < 1500 líneas.
import { isShown, isFocusableShown } from './visibility.js';

function reveal(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
}

/** Tarjeta "Eventos" de la pestaña Deportes (si está montada y visible). */
export function getSportsBanner() {
  const el = document.querySelector('.home-main .sports-section #sports-open-events');
  return isFocusableShown(el) ? el : null;
}

/** Primer elemento del contenido bajo la sección de Eventos (carrusel o cuadrícula). */
function getContentBelowSports(getBottomBar) {
  const stage = document.querySelector('.home-main .carousel-stage');
  if (isShown(stage)) return stage;
  const gridCard = [...document.querySelectorAll('.home-main .category-grid .lib-card[data-focusable]')].find(isFocusableShown);
  if (gridCard) return gridCard;
  return typeof getBottomBar === 'function' ? getBottomBar() : null;
}

/**
 * Gestiona la flecha pulsada si el foco está en la sección de Eventos.
 * Devuelve true si la ha gestionado (aunque no haya movido el foco).
 */
export function handleSportsSectionNav(cur, dir, getBottomBar) {
  const section = cur?.closest?.('.home-main .sports-section');
  if (!section) return false;
  const btns = [...section.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
  const idx = btns.indexOf(cur);
  if (dir === 'left') {
    if (idx > 0) reveal(btns[idx - 1]);
    return true;
  }
  if (dir === 'right') {
    if (idx >= 0 && idx < btns.length - 1) reveal(btns[idx + 1]);
    return true;
  }
  if (dir === 'up') {
    const carouselLogo = document.querySelector('.home-screen--carousel #home-logo[data-focusable]');
    const target = (isFocusableShown(carouselLogo) && carouselLogo)
      || [...document.querySelectorAll('.category-sort-bar .category-sort-toggle, .category-views-bar [data-focusable]')].find(isFocusableShown)
      || document.querySelector('.home-nav-item.active')
      || document.querySelector('.home-nav-item');
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
      document.querySelector('.home-main')?.scrollTo?.({ top: 0, behavior: 'smooth' });
    }
    return true;
  }
  if (dir === 'down') {
    reveal(getContentBelowSports(getBottomBar));
    return true;
  }
  return false;
}
