// src/skins/androidtv/tvNav.js
// Navegación con mando (D-pad) dentro de las pantallas de la skin Android TV.
// Se engancha en fase de captura al contenedor de la skin y marca el evento como gestionado,
// así el manejador global (ui/dpad.js) no interfiere. El carrusel conserva su propio control
// de izquierda/derecha/abajo; aquí solo se añade "arriba → botón Volver".
import { findNeighbor } from '../../ui/spatialNav.js';
import { isAndroidApp } from '../../core/platform.js';

const DIRS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

/** Enfoca un elemento y lo deja a la vista (filas horizontales centradas, portada arriba del todo). */
// Pulsaciones seguidas (flecha mantenida o pulsada deprisa): sin animación de desplazamiento. Cada
// desplazamiento suave se encadenaba con el anterior y en Fire TV / Android TV con poca memoria el foco
// iba muy por detrás del mando (p. ej. en la fila "En directo" de Deportes).
const FAST_REPEAT_MS = 260;
let lastFocusAt = 0;

// v0.9.95: tecla mantenida. El mando repite la flecha 20-30 veces por segundo y cada repetición
// movía el foco, hacía crecer otra portada y relanzaba el desplazamiento: las tarjetas se veían
// a medio crecer y la fila daba tirones. Ahora, con la tecla mantenida, el foco avanza como mucho
// una tarjeta cada HOLD_STEP_MS y el resto de repeticiones se ignora.
const HOLD_STEP_MS = 140;
let lastMoveAt = 0;
let holdTimer = null;

/**
 * v0.9.95 (APK): las filas se mueven con transform (lo hace la GPU) en vez de desplazar su scroll.
 * Así el movimiento es fluido en teles con poca potencia y, como la fila ya no tiene scroll propio,
 * la portada enfocada puede crecer sin que se le corte el borde ni el brillo de arriba.
 * En Web (ratón y pantallas táctiles) se mantiene el scroll normal para poder arrastrar las filas.
 */
const USE_TRANSFORM_ROWS = isAndroidApp();

function moveTrack(track, el, fast) {
  const cards = track.children;
  const last = cards[cards.length - 1];
  const padRight = parseFloat(getComputedStyle(track).paddingRight) || 0;
  const contentW = last ? last.offsetLeft + last.offsetWidth + padRight : track.clientWidth;
  const maxX = Math.max(0, contentW - track.clientWidth);
  const x = Math.min(maxX, Math.max(0, el.offsetLeft - (track.clientWidth - el.offsetWidth) / 2));
  if (track._tvX === x) return;
  track._tvX = x;
  track.classList.toggle('is-fast', !!fast);
  track.style.transform = `translate3d(${-Math.round(x)}px, 0, 0)`;
}

export function focusTv(el, { smooth = true } = {}) {
  if (!el) return;
  el.focus({ preventScroll: true });
  const now = Date.now();
  const repeating = now - lastFocusAt < FAST_REPEAT_MS;
  lastFocusAt = now;
  const behavior = smooth && !repeating ? 'smooth' : 'auto';
  const scroller = el.closest('.tv-skin');
  if (el.closest('.tv-home-hero') || el.classList.contains('tv-profile') || el.classList.contains('tv-search-trigger') || el.classList.contains('tv-fav-trigger') || el.classList.contains('tv-refresh-trigger')) {
    if (scroller && scroller.scrollTop > 1) scroller.scrollTo({ top: 0, behavior });
    return;
  }
  const track = el.closest('.tv-row-track');
  if (track) {
    if (track.classList.contains('tv-transform-track')) moveTrack(track, el, repeating);
    else {
      const left = Math.max(0, el.offsetLeft - (track.clientWidth - el.offsetWidth) / 2);
      if (Math.abs(track.scrollLeft - left) > 1) track.scrollTo({ left, behavior });
    }
    const row = el.closest('.tv-row');
    if (row && scroller && row.closest('.tv-home-news')) {
      // Inicio: cada fila ocupa una página entera; se lleva su página arriba del todo
      // (solo si no está ya: antes se relanzaba en cada flecha izquierda/derecha)
      const top = Math.max(0, Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop));
      if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTo({ top, behavior });
    } else if (row && !rowFullyVisible(row, scroller)) {
      // Solo si la fila no se ve entera: antes se llamaba en cada flecha izquierda/derecha
      row.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
    }
    return;
  }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior });
}

function rowFullyVisible(row, scroller) {
  const r = row.getBoundingClientRect();
  const s = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  return r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
}

/** Marca las filas para moverlas con transform (APK). Llamar tras pintar o rehacer filas. */
export function prepareTvTracks(root) {
  if (!USE_TRANSFORM_ROWS || !root) return;
  root.classList.add('tv-transform-rows');
  root.querySelectorAll('.tv-row-track').forEach(track => {
    if (track.classList.contains('tv-transform-track')) return;
    track.classList.add('tv-transform-track');
    track.scrollLeft = 0;
  });
}

export function attachTvNav(root) {
  prepareTvTracks(root);
  // Filas que se añaden o rehacen después (Seguir viendo, En directo, Mis enlaces…)
  let mo = null;
  if (USE_TRANSFORM_ROWS && typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver((list) => {
      const added = list.some(m => [...m.addedNodes].some(n => n.nodeType === 1
        && (n.classList?.contains('tv-row-track') || n.querySelector?.('.tv-row-track'))));
      if (added) prepareTvTracks(root);
    });
    mo.observe(root, { childList: true, subtree: true });
  }
  const onKey = (e) => {
    const dir = DIRS[e.key];
    if (!dir) return;
    const cur = document.activeElement;
    if (!cur || !root.contains(cur)) return;
    // Tecla mantenida: una tarjeta cada HOLD_STEP_MS como mucho (el carrusel de categorías va aparte)
    if (e.repeat && !cur.classList.contains('carousel-stage') && !cur.closest('.carousel-view')) {
      const now = Date.now();
      if (now - lastMoveAt < HOLD_STEP_MS) { e.preventDefault(); e.stopPropagation(); return; }
      lastMoveAt = now;
      root.classList.add('tv-holding');
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => root.classList.remove('tv-holding'), 260);
    } else lastMoveAt = Date.now();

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

    // Inicio: orden fijo, sin adivinar por geometría.
    //  · Botones de categoría → abajo: primera tarjeta de la primera fila (Seguir viendo o, si no hay, Novedades).
    //  · Tarjeta → abajo: primera tarjeta de la fila siguiente. Arriba: primera tarjeta de la fila anterior,
    //    o el primer botón de categoría desde la primera fila.
    //  · Izquierda en la primera tarjeta y derecha en la última: no hacen nada.
    if (cur.classList.contains('tv-menu-btn') && dir === 'down') {
      e.preventDefault();
      e.stopPropagation();
      const firstCard = root.querySelector('.tv-home-news .tv-row .tv-card');
      if (firstCard) focusTv(firstCard);
      return;
    }
    if (cur.classList.contains('tv-card') && cur.closest('.tv-home-news')) {
      e.preventDefault();
      e.stopPropagation();
      const curRow = cur.closest('.tv-row');
      const rows = [...root.querySelectorAll('.tv-home-news .tv-row')].filter(r => r.querySelector('.tv-card'));
      const idx = rows.indexOf(curRow);
      if (dir === 'left' || dir === 'right') {
        const sib = dir === 'left' ? cur.previousElementSibling : cur.nextElementSibling;
        if (sib?.classList.contains('tv-card')) focusTv(sib);
        return; // primera / última tarjeta: se queda donde está
      }
      if (dir === 'down') {
        const next = rows[idx + 1]?.querySelector('.tv-card');
        if (next) focusTv(next);
        return;
      }
      // arriba
      const prev = idx > 0 ? rows[idx - 1]?.querySelector('.tv-card') : null;
      focusTv(prev || root.querySelector('.tv-menu-btn'));
      return;
    }
    // Fila superior de Inicio: Buscar ⇄ Favoritos (estrella) ⇄ Perfil; abajo, a los botones de categoría
    const TOP_ORDER = ['.tv-search-trigger', '.tv-fav-trigger', '.tv-refresh-trigger', '.tv-profile'];
    const topIdx = TOP_ORDER.findIndex(sel => cur.matches(sel));
    if (topIdx >= 0 && dir === 'down') {
      const targetBtn = (cur.classList.contains('tv-profile') || cur.classList.contains('tv-refresh-trigger'))
        ? (root.querySelector('.tv-menu-btn:last-of-type') || root.querySelector('.tv-menu-btn'))
        : root.querySelector('.tv-menu-btn');
      if (targetBtn) {
        e.preventDefault();
        e.stopPropagation();
        focusTv(targetBtn);
        return;
      }
    }
    if (topIdx >= 0 && (dir === 'left' || dir === 'right')) {
      const step = dir === 'right' ? 1 : -1;
      for (let i = topIdx + step; i >= 0 && i < TOP_ORDER.length; i += step) {
        const target = root.querySelector(TOP_ORDER[i]);
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          focusTv(target);
          return;
        }
      }
      e.preventDefault();
      e.stopPropagation();
      return; // extremos: se queda donde está
    }

    // Deportes: orden fijo por filas (En directo → Mis enlaces → Vídeos nuevos), sin adivinar por geometría.
    //  · Volver → abajo: primer elemento de la primera fila.
    //  · Izquierda/derecha: elemento vecino de la misma fila; en los extremos no hace nada.
    //  · Abajo/arriba: primer elemento de la fila siguiente/anterior (desde la primera fila, arriba → Volver).
    if (root.classList.contains('tv-sports')) {
      const rows = [...root.querySelectorAll('.tv-row')].filter(r => !r.hidden && r.querySelector('[data-focusable]'));
      const firstOf = (r) => r?.querySelector('.tv-row-track [data-focusable]') || r?.querySelector('[data-focusable]');
      if (cur.classList.contains('tv-back')) {
        if (dir === 'down' || dir === 'right') {
          e.preventDefault();
          e.stopPropagation();
          focusTv(firstOf(rows[0]));
        }
        return;
      }
      const curRow = cur.closest('.tv-row');
      if (curRow) {
        e.preventDefault();
        e.stopPropagation();
        const idx = rows.indexOf(curRow);
        if (dir === 'left' || dir === 'right') {
          const items = [...curRow.querySelectorAll('[data-focusable]')];
          const i = items.indexOf(cur);
          const sib = items[dir === 'left' ? i - 1 : i + 1];
          if (sib) focusTv(sib);
          return;
        }
        if (dir === 'down') {
          const next = firstOf(rows[idx + 1]);
          if (next) focusTv(next);
          return;
        }
        focusTv(idx > 0 ? firstOf(rows[idx - 1]) : root.querySelector('.tv-back'));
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
  return () => { root.removeEventListener('keydown', onKey, true); mo?.disconnect(); };
}
