// src/ui/dpadSports.js
// Navegación con mando de la sección "Eventos" de la pestaña Deportes
// Fila 1: tarjeta Eventos + Fuentes Telegram + Fuentes URL + Borrar. Fila 2 (opcional): tarjetas de URLs personalizadas.
// Orden fijo: cabecera → fila 1 → fila 2 → contenido (carrusel o cuadrícula), y lo mismo al revés.
// Separado de dpad.js para mantenerlo < 1500 líneas.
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

/** Primera tarjeta de URL personalizada (fila bajo Eventos), si existe y es visible. */
function getFirstLinkCard() {
  const el = document.querySelector('.home-main .sports-section .sports-links-row [data-focusable]');
  return isFocusableShown(el) ? el : null;
}

/** Lo último de la sección Eventos: destino al subir desde el carrusel o la cuadrícula. */
export function getSportsBottomTarget() {
  return getFirstLinkCard() || getSportsBanner();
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
  const inLinks = Boolean(cur.closest('.sports-links-row'));
  const rowEl = inLinks ? cur.closest('.sports-links-row') : section.querySelector('.sports-section-row');
  const btns = [...(rowEl || section).querySelectorAll('[data-focusable]')].filter(isFocusableShown);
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
    if (inLinks) {
      reveal(getSportsBanner());
      return true;
    }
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
    const firstLink = !inLinks ? getFirstLinkCard() : null;
    reveal(firstLink || getContentBelowSports(getBottomBar));
    return true;
  }
  return false;
}
