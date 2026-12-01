// src/ui/visibility.js
// Visibilidad real de elementos para la navegación con mando (D-pad).
// `offsetParent` es null en elementos con `position: fixed` aunque estén en pantalla
// (barra de subidas, botón "Mostrar", botón de cerrar sesión…), así que no sirve por sí solo.

/** true si el elemento está en el documento y se dibuja en pantalla. */
export function isShown(el) {
  if (!el || !el.isConnected) return false;
  if (el.offsetParent) return true;
  if (!el.getClientRects().length) return false;
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden';
}

/** true si el elemento se ve y no está deshabilitado. */
export function isFocusableShown(el) {
  return isShown(el) && !el.disabled;
}
