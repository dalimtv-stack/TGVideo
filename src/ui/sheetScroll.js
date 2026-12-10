// src/ui/sheetScroll.js
// Desplaza un formulario de ajustes para que el control enfocado se vea ENTERO.
// scrollIntoView({ block: 'nearest' }) no basta en estos formularios:
//  - la barra «Guardar» va fija abajo (position: sticky) y tapaba el último control enfocado;
//  - en los deslizadores el foco está en la barra fina (6 px): se veía la barra pero no su
//    título ni sus marcas, y el siguiente bloque quedaba escondido bajo «Guardar».
// Aquí se muestra la fila completa (etiqueta, deslizador, marcas) dentro del hueco libre entre
// la cabecera y la barra de botones. Común a las dos skins (TV con mando y web/móvil).

const ROW_SELECTOR = [
  '.ui-scale-setting',
  '.settings-radio-label',
  '.settings-checkbox-label',
  '.settings-label-inline',
  '.settings-avatar-row',
  '.skin-choice',
  '.news-option',
  '.settings-actions-inline',
].join(', ');

const MARGIN = 12; // aire alrededor del control, para que el foco (escalado) no toque los bordes

function isScroller(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  const oy = getComputedStyle(el).overflowY;
  return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1;
}

function scrollParent(el, stop) {
  for (let p = el.parentElement; p && p !== stop?.parentElement; p = p.parentElement) {
    if (isScroller(p)) return p;
    if (p === stop) break;
  }
  return null;
}

/** Barra de botones fija (sticky) del mismo contenedor que tapa la parte de abajo. */
function stickyFooterHeight(scroller, el) {
  let h = 0;
  scroller.querySelectorAll('.settings-actions').forEach(bar => {
    if (bar.contains(el)) return;
    if (getComputedStyle(bar).position !== 'sticky') return;
    const r = bar.getBoundingClientRect();
    if (r.height) h = Math.max(h, r.height);
  });
  return h;
}

/**
 * Hace visible `el` (y su fila completa) dentro de su contenedor con scroll.
 * @param {Element} el control enfocado
 * @param {{ root?: Element, smooth?: boolean }} opts root: límite de búsqueda (el overlay)
 */
export function revealInSheet(el, { root = null, smooth = true } = {}) {
  if (!el?.getBoundingClientRect) return;
  const row = el.closest?.(ROW_SELECTOR);
  const target = row && (!root || root.contains(row)) ? row : el;
  const scroller = scrollParent(target, root);
  if (!scroller) {
    try { target.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
    return;
  }
  const box = scroller.getBoundingClientRect();
  const r = target.getBoundingClientRect();
  const viewTop = box.top + MARGIN;
  const viewBottom = box.bottom - stickyFooterHeight(scroller, el) - MARGIN;
  let delta = 0;
  if (r.height > viewBottom - viewTop) delta = r.top - viewTop;      // más alto que el hueco: se alinea arriba
  else if (r.top < viewTop) delta = r.top - viewTop;                 // tapado por arriba
  else if (r.bottom > viewBottom) delta = r.bottom - viewBottom;     // tapado por la barra de abajo
  // Primer control: se vuelve arriba del todo para que se vean el título del bloque y la cabecera
  if (delta < 0 && scroller.scrollTop + delta < 48) delta = -scroller.scrollTop;
  if (!delta) return;
  scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: smooth ? 'smooth' : 'auto' });
}
