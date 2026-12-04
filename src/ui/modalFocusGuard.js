// src/ui/modalFocusGuard.js
// Mantiene el foco del mando DENTRO del modal abierto.
// Al volver de una web, la pantalla de debajo (Deportes, agenda…) se repinta y enfoca su primera tarjeta
// mientras el modal de la lista o de las señales sigue abierto: el foco quedaba detrás, Atrás o una flecha
// actuaban sobre la pantalla de debajo y el modal se quedaba abierto encima.
// Ahora, si algo intenta enfocar un elemento fuera del modal superior, el foco vuelve al modal.
import { isFocusableShown } from './visibility.js';

const MODAL_SELECTOR = '.pc-context-menu, .admin-modal-overlay, .modal-overlay, .settings-overlay, .player-tracks-overlay, .player-next-up, .carousel-trailer-modal';

/** Modal superior abierto (el selector de opciones del mando manda sobre todos). */
export function topModal() {
  return document.querySelector('.tv-select-overlay') || [...document.querySelectorAll(MODAL_SELECTOR)].at(-1) || null;
}

let installed = false;
const lastInside = new WeakMap();

export function installModalFocusGuard() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('focusin', (e) => {
    const modal = topModal();
    const target = e.target;
    if (!modal || !target || target === document.body) return;
    if (modal.contains(target)) { lastInside.set(modal, target); return; }
    // Un reproductor o pantalla de búsqueda/errores abiertos encima del modal mandan
    if (target.closest?.('.player')) return;
    const prev = lastInside.get(modal);
    const back = (prev && prev.isConnected && modal.contains(prev) && isFocusableShown(prev))
      ? prev
      : [...modal.querySelectorAll('[data-focusable]')].find(isFocusableShown) || modal.querySelector('button, input, select');
    if (back && back !== target) {
      try { back.focus({ preventScroll: true }); } catch (_) {}
    }
  }, true);
}
