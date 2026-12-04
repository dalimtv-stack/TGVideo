// src/ui/dpad.js
// Navegación espacial D-Pad (Android TV / Fire TV / teclado)
import { App } from '@capacitor/app';
import { removeActiveMenu, openContextMenuForFocusedElement, isMenuKey } from './contextMenu.js';
import { openSelectPicker, closeSelectPicker, isSelectPickerOpen } from './tvSelect.js';
import { isShown, isFocusableShown } from './visibility.js';
import { installModalFocusGuard } from './modalFocusGuard.js';
import { getSportsBanner, getSportsBottomTarget, handleSportsSectionNav } from './dpadSports.js';

let onBack = null;
let initialized = false;
let activePlayerController = null;

export function setBackHandler(fn) {
  onBack = fn;
}

export function registerPlayerController(controller) {
  activePlayerController = controller;
}

export function unregisterPlayerController() {
  activePlayerController = null;
}

export function handleBack() {
  // -1. Selector de opciones para mando (desplegables en Android TV)
  if (isSelectPickerOpen()) {
    closeSelectPicker();
    return true;
  }

  // 0. Menús contextuales de PC / Android TV
  const contextMenu = document.querySelector('.pc-context-menu');
  if (contextMenu) {
    if (typeof removeActiveMenu === 'function') {
      removeActiveMenu();
    } else {
      contextMenu.remove();
    }
    return true;
  }

  // 0.05 Barra de subidas: solo si el foco está dentro. Maximizada → restaurar tamaño; normal → ocultar
  const uploadBar = document.getElementById('admin-global-upload-bar');
  const activeEl = document.activeElement;
  if (isShown(uploadBar) && !uploadBar.classList.contains('is-hidden') && activeEl && uploadBar.contains(activeEl)) {
    if (uploadBar.classList.contains('is-maximized')) {
      const toggleMaxBtn = uploadBar.querySelector('#upload-bar-btn-toggle-max, #upload-bar-btn-restore-header, [data-toggle-maximize]');
      if (toggleMaxBtn) { toggleMaxBtn.click(); return true; }
    }
    const hideBtn = document.getElementById('upload-bar-btn-hide-right') || document.getElementById('upload-bar-btn-hide-left');
    if (hideBtn) {
      hideBtn.click();
      return true;
    }
  }

  // 0.1 Modales de administración o diálogos
  const adminModal = document.querySelector('.admin-modal-overlay, .modal-overlay');
  if (adminModal) {
    const cancelBtn = adminModal.querySelector('#modal-cancel-btn, #reupload-cancel, #bulk-id-cancel, #prog-cancel-btn, #sports-links-close, [data-action="cancel"], .btn-cancel, .btn-close, .modal-close, [aria-label="Cerrar"], .btn-secondary');
    if (cancelBtn) cancelBtn.click();
    else adminModal.remove();
    return true;
  }

  // 1. Cerrar diálogo modal si está abierto
  const trailerModal = document.querySelector('.carousel-trailer-modal');
  if (trailerModal) {
    const closeBtn = trailerModal.querySelector('.carousel-trailer-close');
    if (closeBtn) closeBtn.click();
    else trailerModal.remove();
    return true;
  }
  const tracksOverlay = document.querySelector('.player-tracks-overlay');
  if (tracksOverlay) {
    const closeBtn = tracksOverlay.querySelector('.player-tracks-close');
    if (closeBtn) closeBtn.click();
    else tracksOverlay.remove();
    return true;
  }
  const nextUp = document.querySelector('.player-next-up');
  if (nextUp) {
    const cancelBtn = nextUp.querySelector('.player-next-up-cancel');
    if (cancelBtn) cancelBtn.click();
    else nextUp.remove();
    return true;
  }
  const overlay = [...document.querySelectorAll('.settings-overlay')].at(-1);
  if (overlay) {
    const closeBtn = overlay.querySelector('[aria-label="Cerrar"]');
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
    overlay.remove();
    return true;
  }

  // 1.9 Pantallas secundarias de la skin Android TV (categoría, deportes, buscador). Va DESPUÉS de los
  // modales: antes Atrás saltaba a Inicio dejando abierto el modal de la lista o de las señales.
  const tvSkinBackBtn = !activePlayerController && document.querySelector('.tv-skin:not(.tv-home) .tv-back');
  if (tvSkinBackBtn) {
    tvSkinBackBtn.click();
    return true;
  }

  // 2. Si el reproductor de vídeo está abierto, cerrarlo prioritariamente
  if (activePlayerController && typeof activePlayerController.close === 'function') {
    activePlayerController.close();
    return true;
  }
  const playerBack = document.querySelector('#pl-back, #pl-btn-back');
  if (playerBack) {
    playerBack.click();
    return true;
  }

  // 3. Ejecutar handler de volver registrado
  if (typeof onBack === 'function') {
    onBack();
    return true;
  }

  return false;
}
// Desplazamiento de las filas de la home (carruseles)
// Un único scroll por eje y por contenedor: antes se encadenaban varios scrollIntoView/scrollTo
// "smooth" sobre el mismo contenedor y el último cancelaba al anterior (la fila quedaba sin centrar
// y, al volver a la primera, con el título cortado). Además scrollIntoView arrastraba a los
// contenedores ancestros (.home-screen), desplazando también la cabecera.
/** Centra verticalmente una fila en el área desplazable de la home (la primera fila va al tope). */
export function centerRowInView(row, behavior = 'smooth') {
  if (!row) return;
  try {
    row.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
  } catch (_) {
    const scroller = document.querySelector('.home-main');
    if (scroller) {
      const s = scroller.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      const delta = (r.top + r.height / 2) - (s.top + s.height / 2);
      scroller.scrollTo({ top: scroller.scrollTop + delta, behavior });
    }
  }
}

/** Centra horizontalmente un elemento dentro de su carrusel. */
function centerInTrack(track, el, behavior = 'smooth') {
  if (!track || !el) return;
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'center', behavior });
  } catch (_) {
    const t = track.getBoundingClientRect();
    const e = el.getBoundingClientRect();
    const left = Math.max(0, track.scrollLeft + (e.left + e.width / 2) - (t.left + t.width / 2));
    if (Math.abs(left - track.scrollLeft) > 1) track.scrollTo({ left, behavior });
  }
}

/** Da el foco a un elemento de una fila y lo deja centrado (horizontal en su carrusel, vertical en pantalla). */
export function focusInRow(target, { behavior = 'smooth' } = {}) {
  if (!target) return;
  target.focus({ preventScroll: true });
  const track = target.closest('.row-track');
  const row = target.closest('.row');
  centerInTrack(track, target, behavior);
  centerRowInView(row, behavior);
}

/** Foco + revelado: en filas centra; fuera de ellas usa el desplazamiento mínimo. */
function focusAndReveal(el) {
  if (!el) return;
  if (el.closest?.('.row-track')) { focusInRow(el); return; }
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
}

const focusCenter = focusAndReveal;

function getBottomUploadBarTarget() {
  const uploadBar = document.getElementById('admin-global-upload-bar');
  if (isShown(uploadBar)) {
    const focusable = [...uploadBar.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
    if (focusable.length) return focusable[0];
  }
  const showBtn = document.getElementById('btn-show-upload-bar');
  if (isFocusableShown(showBtn)) return showBtn;
  return null;
}

function move(dir) {
  // Si hay un modal abierto, limitar la navegación a los elementos dentro del modal
  // Con modales apilados (p. ej. Skin abierto encima de Ajustes de dispositivo) manda el ÚLTIMO abierto:
  // antes se cogía el primero y el mando saltaba al modal de debajo.
  const modalEl = document.querySelector('.tv-select-overlay') || [...document.querySelectorAll('.pc-context-menu, .admin-modal-overlay, .modal-overlay, .settings-overlay, .player-tracks-overlay, .player-next-up, .carousel-trailer-modal')].at(-1);
  const scope = modalEl || document;
  const items = [...scope.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
  if (!items.length) return;

  // Si hay un modal abierto y el foco no está dentro del modal, capturarlo de inmediato
  if (modalEl && (!document.activeElement || !modalEl.contains(document.activeElement))) {
    const firstModal = items[0] || modalEl.querySelector('button, input, select');
    if (firstModal) {
      firstModal.focus({ preventScroll: true });
      firstModal.classList.add('dpad-focused');
      firstModal.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
      return;
    }
  }

  const cur = document.activeElement && scope.contains(document.activeElement) ? document.activeElement : null;
  if (!cur) {
    const detail = document.querySelector('.detail');
    const first = detail
      ? (detail.querySelector('#d-play') || detail.querySelector('.season-btn.active') || detail.querySelector('#ep-list .ep[data-focusable]'))
      : items[0];
    first?.focus({ preventScroll: true });
    first?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
    return;
  }

  // 0. Navegación vertical directa en menú contextual (.pc-context-menu)
  const curMenu = cur?.closest('.pc-context-menu');
  if (curMenu) {
    const menuItems = [...curMenu.querySelectorAll('.pc-menu-item[data-focusable]')].filter(isFocusableShown);
    if (menuItems.length) {
      const idx = menuItems.indexOf(cur);
      if (dir === 'up') {
        const next = idx > 0 ? menuItems[idx - 1] : menuItems[menuItems.length - 1];
        next?.focus({ preventScroll: true });
        return;
      }
      if (dir === 'down') {
        const next = idx < menuItems.length - 1 ? menuItems[idx + 1] : menuItems[0];
        next?.focus({ preventScroll: true });
        return;
      }
    }
    return;
  }

  // 1. Si está dentro de un carrusel horizontal (.row-track)
  const curTrack = cur.closest('.row-track');
  if (curTrack) {
    const trackItems = [...curTrack.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
    const idx = trackItems.indexOf(cur);
    if (dir === 'left') {
      if (idx > 0) {
        const target = trackItems[idx - 1];
        focusInRow(target);
      }
      return;
    }
    if (dir === 'right') {
      if (idx !== -1 && idx < trackItems.length - 1) {
        const target = trackItems[idx + 1];
        focusInRow(target);
      }
      return;
    }
    if (dir === 'up') {
      const curRow = cur.closest('.row');
      let prevRow = curRow?.previousElementSibling;
      while (prevRow && !prevRow.matches('.row')) {
        prevRow = prevRow.previousElementSibling;
      }
      if (prevRow) {
        const prevTrack = prevRow.querySelector('.row-track');
        const prevItems = [...(prevTrack?.querySelectorAll('[data-focusable]') || [])].filter(isFocusableShown);
        if (prevItems.length) {
          const currentRect = cur.getBoundingClientRect();
          const currentCenter = currentRect.left + currentRect.width / 2;
          const target = prevItems.reduce((best, item) => {
            const r = item.getBoundingClientRect();
            const distance = Math.abs((r.left + r.width / 2) - currentCenter);
            return !best || distance < best.distance ? { item, distance } : best;
          }, null)?.item || prevItems[0];
          focusInRow(target);
          return;
        }
      } else {
        // Primera fila: subir a la sección activa; fallback a controles de cabecera.
        const activeTab = document.querySelector('.home-nav-item.active');
        if (activeTab) {
          activeTab.focus();
          activeTab.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
          return;
        }
        const headerBtn = document.querySelector('#btn-reload, #btn-change-profile');
        if (headerBtn) {
          headerBtn.focus();
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }
      }
    }
    if (dir === 'down') {
      const curRow = cur.closest('.row');
      let nextRow = curRow?.nextElementSibling;
      while (nextRow && !nextRow.matches('.row')) {
        nextRow = nextRow.nextElementSibling;
      }
      if (nextRow) {
        const nextTrack = nextRow.querySelector('.row-track');
        const nextItems = [...(nextTrack?.querySelectorAll('[data-focusable]') || [])].filter(isFocusableShown);
        if (nextItems.length) {
          const currentRect = cur.getBoundingClientRect();
          const currentCenter = currentRect.left + currentRect.width / 2;
          const target = nextItems.reduce((best, item) => {
            const r = item.getBoundingClientRect();
            const distance = Math.abs((r.left + r.width / 2) - currentCenter);
            return !best || distance < best.distance ? { item, distance } : best;
          }, null)?.item || nextItems[0];
          focusInRow(target);
          return;
        }
      }
      const bottomBar = getBottomUploadBarTarget();
      if (bottomBar) {
        bottomBar.focus({ preventScroll: true });
        bottomBar.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        return;
      }
      return;
    }
  }

  function getSubheaderOrContent() {
    // Pestaña Deportes: la tarjeta de Eventos es lo primero bajo la cabecera
    const sportsBanner = getSportsBanner();
    if (sportsBanner) return sportsBanner;
    const stage = document.querySelector('.home-main .carousel-stage');
    if (isShown(stage)) return stage;
    const sortToggle = document.querySelector('.category-sort-bar .category-sort-btn.active') || document.querySelector('.category-sort-bar [data-focusable], .category-sort-toggle');
    if (isFocusableShown(sortToggle)) return sortToggle;
    const viewBtn = document.querySelector('.category-views-bar [data-focusable], .category-view-btn');
    if (isFocusableShown(viewBtn)) return viewBtn;
    const firstGridCard = [...document.querySelectorAll('.home-main .category-grid .lib-card[data-focusable]')].find(isFocusableShown);
    if (firstGridCard) return firstGridCard;
    const firstRowCard = document.querySelector('.home-main .row-track .lib-card[data-title]');
    if (firstRowCard) return firstRowCard;
    // Pestaña Externo: banners de canales externos
    const extBanner = [...document.querySelectorAll('.home-main .ext-channel-banner[data-focusable], .ext-channel-banner[data-focusable]')]
      .find(isFocusableShown);
    if (extBanner) return extBanner;
    // Cualquier otra vista montada bajo la cabecera (futuras pestañas): primer elemento enfocable visible
    const anyContent = [...document.querySelectorAll('.home-main [data-focusable]')]
      .find(e => isFocusableShown(e) && !e.closest('.home-header'));
    if (anyContent) return anyContent;
    return null;
  }

  // 2. Si está en el header de la Home (.home-header)
  const curHeader = cur.closest('.home-header');
  if (curHeader) {
    const homeLogo = curHeader.querySelector('#home-logo');
    const nav = curHeader.querySelector('.home-nav');
    const reloadBtn = curHeader.querySelector('#btn-reload');
    const profileBtn = curHeader.querySelector('#btn-change-profile');
    // 2.0 En el logo TGVideo (especialmente en modo carrusel cuando la cabecera está colapsada)
    if (cur === homeLogo) {
      if (dir === 'right') {
        curHeader.classList.add('is-expanded');
        const firstTab = nav?.querySelector('.home-nav-item[data-focusable].active') || nav?.querySelector('.home-nav-item[data-focusable]');
        if (firstTab) {
          firstTab.focus();
          firstTab.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        }
        return;
      }
      if (dir === 'down') {
        curHeader.classList.remove('is-expanded');
        const target = getSubheaderOrContent();
        focusAndReveal(target);
        return;
      }
      if (dir === 'left' || dir === 'up') return;
    }
    // 2.1 En las pestañas de navegación (.home-nav)
    if (nav && nav.contains(cur)) {
      const tabs = [...nav.querySelectorAll('.home-nav-item[data-focusable]')].filter(isFocusableShown);
      const idx = tabs.indexOf(cur);
      if (dir === 'left') {
        if (idx > 0) {
          tabs[idx - 1].focus();
          tabs[idx - 1].scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        } else if (curHeader.querySelector('#home-logo[data-focusable]')) {
          curHeader.querySelector('#home-logo').focus();
        }
        return;
      }
      if (dir === 'right') {
        if (idx >= 0 && idx < tabs.length - 1) {
          tabs[idx + 1].focus();
          tabs[idx + 1].scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        } else {
          const headerTools = curHeader.querySelector('.category-header--in-header [data-focusable]');
          if (headerTools) {
            headerTools.focus();
            headerTools.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
          } else if (reloadBtn) {
            reloadBtn.focus();
          } else if (profileBtn) {
            profileBtn.focus();
          }
        }
        return;
      }
      if (dir === 'down') {
        if (curHeader.classList.contains('home-header--carousel')) {
          curHeader.classList.remove('is-expanded');
        }
        const target = getSubheaderOrContent();
        focusAndReveal(target);
        return;
      }
      if (dir === 'up') return;
    }
    // 2.2 En el botón Actualizar (#btn-reload)
    if (cur === reloadBtn) {
      if (dir === 'left') {
        const headerTool = curHeader.querySelector('.category-header--in-header .category-view-btn') || curHeader.querySelector('.category-header--in-header [data-focusable]');
        if (headerTool) {
          headerTool.focus();
          headerTool.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
          return;
        }
        const tabs = nav ? [...nav.querySelectorAll('.home-nav-item[data-focusable]')].filter(isFocusableShown) : [];
        if (tabs.length) {
          const lastTab = tabs[tabs.length - 1];
          lastTab.focus();
          lastTab.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        }
        return;
      }
      if (dir === 'right') {
        if (profileBtn) profileBtn.focus();
        return;
      }
      if (dir === 'down') {
        if (curHeader.classList.contains('home-header--carousel')) {
          curHeader.classList.remove('is-expanded');
        }
        const target = getSubheaderOrContent();
        focusAndReveal(target);
        return;
      }
      if (dir === 'up') return;
    }
    // 2.3 En el botón Perfil (#btn-change-profile)
    if (cur === profileBtn) {
      if (dir === 'left') {
        if (reloadBtn) reloadBtn.focus();
        else {
          const tabs = nav ? [...nav.querySelectorAll('.home-nav-item[data-focusable]')].filter(isFocusableShown) : [];
          tabs[tabs.length - 1]?.focus();
        }
        return;
      }
      if (dir === 'right') return;
      if (dir === 'down') {
        if (curHeader.classList.contains('home-header--carousel')) {
          curHeader.classList.remove('is-expanded');
        }
        const target = getSubheaderOrContent();
        focusAndReveal(target);
        return;
      }
      if (dir === 'up') return;
    }
  }

  // 2.3b Sección Eventos de la pestaña Deportes (módulo dpadSports.js)
  if (handleSportsSectionNav(cur, dir, getBottomUploadBarTarget)) return;

  // 2.4 Si está en la barra de ordenación de categorías (.category-sort-bar)
  const curSortBar = cur.closest('.category-sort-bar');
  if (curSortBar) {
    const sortBtns = [...curSortBar.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
    const idx = sortBtns.indexOf(cur);
    if (dir === 'left') {
      if (idx > 0) {
        sortBtns[idx - 1].focus();
        sortBtns[idx - 1].scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
      if (curSortBar.closest('.category-header--in-header')) {
        const activeNav = document.querySelector('.home-nav-item.active') || [...document.querySelectorAll('.home-nav-item[data-focusable]')].pop();
        if (activeNav) {
          activeNav.focus();
          activeNav.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
          return;
        }
      }
    }
    if (dir === 'right') {
      if (idx >= 0 && idx < sortBtns.length - 1) {
        sortBtns[idx + 1].focus();
        sortBtns[idx + 1].scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
      const viewBtn = document.querySelector('.category-views-bar [data-focusable]');
      if (viewBtn) {
        viewBtn.focus();
        viewBtn.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
      return;
    }
    if (dir === 'up') {
      const carouselLogo = document.querySelector('.home-screen--carousel #home-logo[data-focusable]');
      if (carouselLogo) { carouselLogo.focus(); return; }
      const activeNav = document.querySelector('.home-nav-item.active') || document.querySelector('.home-nav-item');
      if (activeNav) {
        activeNav.focus();
        activeNav.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
    }
    if (dir === 'down') {
      const sportsBanner = getSportsBanner();
      if (sportsBanner) { focusAndReveal(sportsBanner); return; }
      // Vista carrusel: el foco pasa al carrusel
      const stage = document.querySelector('.home-main .carousel-stage');
      if (stage) { stage.focus({ preventScroll: true }); return; }
      // Cuadrícula: SIEMPRE la primera tarjeta (antes se elegía la más cercana en horizontal, es decir, una del medio)
      const gridCards = [...document.querySelectorAll('.home-main .category-grid .lib-card[data-focusable]')].filter(isFocusableShown);
      if (gridCards.length) {
        const first = gridCards[0];
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        return;
      }
    }
    if (dir === 'right' && curSortBar.closest('.category-header--in-header')) {
      const reloadBtn = document.querySelector('#btn-reload');
      const profileBtn = document.querySelector('#btn-change-profile');
      if (reloadBtn) { reloadBtn.focus(); return; }
      if (profileBtn) { profileBtn.focus(); return; }
    }
    return;
  }

  // 2.4b Si está en la barra de modos de vista (.category-views-bar)
  const curViewsBar = cur.closest('.category-views-bar');
  if (curViewsBar) {
    if (dir === 'left') {
      const sortBtns = [...document.querySelectorAll('.category-sort-bar [data-focusable]')].filter(isFocusableShown);
      const last = sortBtns[sortBtns.length - 1];
      if (last) {
        last.focus();
        last.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
    }
    if (dir === 'up') {
      const carouselLogo = document.querySelector('.home-screen--carousel #home-logo[data-focusable]');
      if (carouselLogo) { carouselLogo.focus(); return; }
      const activeNav = document.querySelector('.home-nav-item.active') || document.querySelector('.home-nav-item');
      if (activeNav) {
        activeNav.focus();
        activeNav.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
    }
    if (dir === 'down') {
      const sportsBanner = getSportsBanner();
      if (sportsBanner) { focusAndReveal(sportsBanner); return; }
      const stage = document.querySelector('.home-main .carousel-stage');
      if (stage) { stage.focus({ preventScroll: true }); return; }
      const gridCards = [...document.querySelectorAll('.home-main .category-grid .lib-card[data-focusable]')].filter(isFocusableShown);
      if (gridCards.length) {
        const first = gridCards[0];
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        return;
      }
    }
    if (dir === 'right' && curViewsBar.closest('.category-header--in-header')) {
      const reloadBtn = document.querySelector('#btn-reload');
      const profileBtn = document.querySelector('#btn-change-profile');
      if (reloadBtn) { reloadBtn.focus(); return; }
      if (profileBtn) { profileBtn.focus(); return; }
    }
    return;
  }

  // 2.4c Si está en el botón de tráiler del carrusel (.carousel-trailer-btn)
  const curTrailerBtn = cur.closest('.carousel-trailer-btn');
  if (curTrailerBtn) {
    if (dir === 'up') {
      const stage = document.querySelector('.carousel-stage');
      if (stage) { stage.focus({ preventScroll: true }); return; }
    }
    if (dir === 'left' || dir === 'right') {
      const navBtn = document.querySelector(`.carousel-stage .carousel-nav.${dir === 'left' ? 'prev' : 'next'}`);
      if (navBtn) navBtn.click();
      return;
    }
    return;
  }

  // 2.5 Navegación dedicada para cuadrículas (.category-grid y .grid-cards de los "+")
  const curGrid = cur.closest('.category-grid, .grid-cards');
  if (curGrid) {
    const cards = [...curGrid.querySelectorAll('.lib-card[data-focusable]')].filter(isFocusableShown);
    const idx = cards.indexOf(cur);
    if (idx !== -1) {
      const curRect = cur.getBoundingClientRect();
      // Mapear elementos de la misma fila visual (mismo centro vertical)
      const sameRowCards = cards.filter(c => {
        const r = c.getBoundingClientRect();
        return Math.abs((r.top + r.height / 2) - (curRect.top + curRect.height / 2)) < curRect.height * 0.45;
      }).sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      const colIdx = sameRowCards.indexOf(cur);
      if (dir === 'left') {
        if (colIdx > 0) {
          const target = sameRowCards[colIdx - 1];
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          return;
        }
      } else if (dir === 'right') {
        if (colIdx !== -1 && colIdx < sameRowCards.length - 1) {
          const target = sameRowCards[colIdx + 1];
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          return;
        }
      } else if (dir === 'up') {
        const aboveCards = cards.filter(c => c.getBoundingClientRect().bottom <= curRect.top + 15);
        if (aboveCards.length === 0) {
          // Primera fila: subir a las herramientas o cabecera
          // Antes se tomaba el botón de orden activo aunque estuviese oculto (barra de orden plegada,
          // display:none): el foco no se movía y solo se podía salir con Atrás. Ahora se elige el
          // primer candidato realmente visible.
          const screen = cur.closest('.grid-screen, .home-screen') || document;
          const isVisible = (el) => isFocusableShown(el);
          const sportsBanner = curGrid.closest('.home-main') ? getSportsBottomTarget() : null;
          if (sportsBanner) { focusAndReveal(sportsBanner); return; }
          const selectors = [
            '.grid-sort-bar [data-focusable].active',
            '.category-sort-bar [data-focusable].active',
            '.grid-sort-bar [data-focusable]',
            '.category-sort-bar [data-focusable]',
            '.category-views-bar [data-focusable]',
            '#grid-btn-back',
            '.home-nav-item.active',
            '.home-nav-item',
            '#home-logo[data-focusable]',
          ];
          let target = null;
          for (const sel of selectors) {
            target = [...screen.querySelectorAll(sel)].find(isVisible) || null;
            if (target) break;
          }
          if (target) {
            target.focus();
            target.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
            return;
          }
        } else {
          const curMidX = (curRect.left + curRect.right) / 2;
          const maxBottomAbove = Math.max(...aboveCards.map(c => c.getBoundingClientRect().bottom));
          const immediateRowAbove = aboveCards.filter(c => Math.abs(c.getBoundingClientRect().bottom - maxBottomAbove) < curRect.height * 0.45);
          let bestCard = immediateRowAbove[0];
          let bestDist = Infinity;
          for (const c of immediateRowAbove) {
            const r = c.getBoundingClientRect();
            const dist = Math.abs((r.left + r.right) / 2 - curMidX);
            if (dist < bestDist) {
              bestDist = dist;
              bestCard = c;
            }
          }
          if (bestCard) {
            bestCard.focus({ preventScroll: true });
            bestCard.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
            return;
          }
        }
      } else if (dir === 'down') {
        const belowCards = cards.filter(c => c.getBoundingClientRect().top >= curRect.bottom - 15);
        if (belowCards.length > 0) {
          const curMidX = (curRect.left + curRect.right) / 2;
          const minTopBelow = Math.min(...belowCards.map(c => c.getBoundingClientRect().top));
          const immediateRowBelow = belowCards.filter(c => Math.abs(c.getBoundingClientRect().top - minTopBelow) < curRect.height * 0.45);
          let bestCard = immediateRowBelow[0];
          let bestDist = Infinity;
          for (const c of immediateRowBelow) {
            const r = c.getBoundingClientRect();
            const dist = Math.abs((r.left + r.right) / 2 - curMidX);
            if (dist < bestDist) {
              bestDist = dist;
              bestCard = c;
            }
          }
          if (bestCard) {
            bestCard.focus({ preventScroll: true });
            bestCard.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
            return;
          }
        }
        const bottomBar = getBottomUploadBarTarget();
        if (bottomBar) {
          bottomBar.focus({ preventScroll: true });
          bottomBar.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          return;
        }
      }
      return;
    }
  }

  // 3. Si está dentro de la ficha de detalle (.detail)
  const detailScreen = cur.closest('.detail');
  if (detailScreen && !modalEl) {
    const backBtn = detailScreen.querySelector('#d-back');
    const fixMetaBtn = detailScreen.querySelector('#d-fix-meta');
    const imagesBtn = detailScreen.querySelector('#d-images');
    const synToggle = detailScreen.querySelector('.btn-syn-toggle:not([hidden])');
    const playBtn = detailScreen.querySelector('#d-play');
    const favBtn = detailScreen.querySelector('#d-fav');
    const watchedBtn = detailScreen.querySelector('#d-watched');
    const trailerBtn = detailScreen.querySelector('#d-trailer');
    const seasonActive = detailScreen.querySelector('.seasons-track .season-btn.active') || detailScreen.querySelector('.seasons-track .season-btn');
    const curSeasonTrack = cur.closest('.seasons-track');
    const curEpList = cur.closest('#ep-list');
    // 3.1 Botón Volver (#d-back)
    if (cur === backBtn) {
      if (dir === 'right') {
        const target = fixMetaBtn || imagesBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const target = synToggle || playBtn || favBtn || watchedBtn || seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.2 Botón Identificación TMDB (#d-fix-meta)
    if (cur === fixMetaBtn) {
      if (dir === 'left') {
        focusCenter(backBtn); return;
      }
      if (dir === 'right') {
        focusCenter(imagesBtn); return;
      }
      if (dir === 'down') {
        const target = playBtn || favBtn || watchedBtn || synToggle || seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.25 Botón Imágenes (#d-images)
    if (cur === imagesBtn) {
      if (dir === 'left') {
        const target = fixMetaBtn || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const target = playBtn || favBtn || watchedBtn || synToggle || seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.3 Botón sinopsis "más" / "menos" (.btn-syn-toggle)
    if (cur === synToggle) {
      if (dir === 'up') {
        const target = backBtn || fixMetaBtn || imagesBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const target = playBtn || favBtn || watchedBtn || seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      if (dir === 'left') {
        focusCenter(backBtn); return;
      }
      if (dir === 'right') {
        const target = fixMetaBtn || imagesBtn;
        focusCenter(target); return;
      }
      return;
    }
    // 3.4 Botón Reproducir / Continuar (#d-play)
    if (cur === playBtn) {
      if (dir === 'up') {
        const target = synToggle || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'right') {
        const target = favBtn || watchedBtn || fixMetaBtn || imagesBtn;
        focusCenter(target); return;
      }
      if (dir === 'left') {
        focusCenter(backBtn); return;
      }
      if (dir === 'down') {
        const target = seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.42 Botón Favoritos (#d-fav)
    if (cur === favBtn) {
      if (dir === 'left') {
        const target = playBtn || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'right') {
        const target = watchedBtn || fixMetaBtn || imagesBtn;
        focusCenter(target); return;
      }
      if (dir === 'up') {
        const target = synToggle || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const target = seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.44 Botón Marcar como visto (#d-watched)
    if (cur === watchedBtn) {
      if (dir === 'left') {
        const target = favBtn || playBtn || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'right') {
        const target = trailerBtn || imagesBtn || fixMetaBtn;
        focusCenter(target); return;
      }
      if (dir === 'up') {
        const target = imagesBtn || fixMetaBtn || synToggle || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const target = seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.45 Botón Tráiler (#d-trailer)
    if (cur === trailerBtn) {
      if (dir === 'left') {
        const target = watchedBtn || favBtn || playBtn || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'right') {
        const target = imagesBtn || fixMetaBtn;
        focusCenter(target); return;
      }
      if (dir === 'up') {
        const target = imagesBtn || fixMetaBtn || synToggle || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const target = seasonActive || detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(target); return;
      }
      return;
    }
    // 3.5 Selector de temporadas (.seasons-track)
    if (curSeasonTrack) {
      const sItems = [...curSeasonTrack.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
      const sIdx = sItems.indexOf(cur);
      if (dir === 'left' && sIdx > 0) {
        sItems[sIdx - 1].focus();
        sItems[sIdx - 1].scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
      if (dir === 'right' && sIdx !== -1 && sIdx < sItems.length - 1) {
        sItems[sIdx + 1].focus();
        sItems[sIdx + 1].scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
        return;
      }
      if (dir === 'up') {
        const target = playBtn || favBtn || watchedBtn || trailerBtn || synToggle || backBtn;
        focusCenter(target); return;
      }
      if (dir === 'down') {
        const firstEp = detailScreen.querySelector('#ep-list .ep[data-focusable]');
        focusCenter(firstEp); return;
      }
      return;
    }
    // 3.6 Lista de episodios / archivos (#ep-list) y botones de acción (mover, identificar, TMDB)
    if (curEpList) {
      const isEpAction = cur.classList.contains('episode-move-btn') ||
                         cur.classList.contains('episode-identification-btn') ||
                         cur.classList.contains('saga-film-btn-meta');
      const curEp = isEpAction ? cur.closest('.ep') : cur;
      const epItems = [...curEpList.querySelectorAll('.ep[data-focusable]')].filter(isFocusableShown);
      const epIdx = epItems.indexOf(curEp);
      if (isEpAction) {
        const curActions = curEp ? [...curEp.querySelectorAll('.episode-move-btn, .episode-identification-btn, .saga-film-btn-meta')].filter(isFocusableShown) : [];
        const actionIdx = curActions.indexOf(cur);
        if (dir === 'left') {
          if (actionIdx > 0) {
            const prevAction = curActions[actionIdx - 1];
            prevAction.focus();
            prevAction.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
          } else focusCenter(curEp); return;
        }
        if (dir === 'right') {
          if (actionIdx !== -1 && actionIdx < curActions.length - 1) {
            const nextAction = curActions[actionIdx + 1];
            nextAction.focus();
            nextAction.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
          }
          return;
        }
        if (dir === 'up') {
          if (epIdx > 0) {
            const prevEp = epItems[epIdx - 1];
            const prevActions = [...prevEp.querySelectorAll('.episode-move-btn, .episode-identification-btn, .saga-film-btn-meta')].filter(isFocusableShown);
            const target = prevActions[Math.min(actionIdx >= 0 ? actionIdx : 0, prevActions.length - 1)] || prevEp;
            target.focus();
            target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
          } else {
            const target = seasonActive || playBtn || favBtn || watchedBtn || trailerBtn || synToggle || backBtn;
            focusCenter(target);
          }
          return;
        }
        if (dir === 'down') {
          if (epIdx !== -1 && epIdx < epItems.length - 1) {
            const nextEp = epItems[epIdx + 1];
            const nextActions = [...nextEp.querySelectorAll('.episode-move-btn, .episode-identification-btn, .saga-film-btn-meta')].filter(isFocusableShown);
            const target = nextActions[Math.min(actionIdx >= 0 ? actionIdx : 0, nextActions.length - 1)] || nextEp;
            target.focus();
            target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
          }
          return;
        }
        return;
      }
      // Foco en el cuerpo del elemento de episodio (.ep)
      if (dir === 'right') {
        const firstAction = cur.querySelector?.('.episode-move-btn, .episode-identification-btn, .saga-film-btn-meta');
        if (firstAction) {
          firstAction.focus();
          firstAction.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
          return;
        }
        if (seasonActive) {
          const sItems = [...detailScreen.querySelectorAll('.seasons-track [data-focusable]')].filter(isFocusableShown);
          const actIdx = sItems.indexOf(seasonActive);
          const targetSeason = sItems[Math.min(sItems.length - 1, actIdx + 1)];
          if (targetSeason && targetSeason !== seasonActive) {
            targetSeason.click();
            targetSeason.focus();
            targetSeason.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
          }
        }
        return;
      }
      if (dir === 'left') {
        if (seasonActive) {
          const sItems = [...detailScreen.querySelectorAll('.seasons-track [data-focusable]')].filter(isFocusableShown);
          const actIdx = sItems.indexOf(seasonActive);
          const targetSeason = sItems[Math.max(0, actIdx - 1)];
          if (targetSeason && targetSeason !== seasonActive) {
            targetSeason.click();
            targetSeason.focus();
            targetSeason.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
          }
        }
        return;
      }
      if (dir === 'up') {
        if (epIdx > 0) {
          epItems[epIdx - 1].focus();
          epItems[epIdx - 1].scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
        } else {
          const target = seasonActive || playBtn || favBtn || watchedBtn || trailerBtn || synToggle || backBtn;
          focusCenter(target);
        }
        return;
      }
      if (dir === 'down') {
        if (epIdx !== -1 && epIdx < epItems.length - 1) {
          epItems[epIdx + 1].focus();
          epItems[epIdx + 1].scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
          return;
        }
        const bottomBar = getBottomUploadBarTarget();
        if (bottomBar) { bottomBar.focus({ preventScroll: true }); return; }
        return;
      }
      return;
    }
  }

  // 3.8 Navegación dedicada para el Panel de Administración (.admin-screen)
  const adminScreen = cur.closest('.admin-screen');
  if (adminScreen && !modalEl) {
    const backBtn = adminScreen.querySelector('#admin-btn-back');
    const sidebar = adminScreen.querySelector('.admin-sidebar');
    const mainPanel = adminScreen.querySelector('.admin-main');
    // Botón Volver del Admin (#admin-btn-back)
    if (cur === backBtn) {
      if (dir === 'down') {
        const activeTab = sidebar?.querySelector('.admin-tab-btn.is-active[data-focusable]') || sidebar?.querySelector('.admin-tab-btn[data-focusable]');
        if (activeTab) {
          activeTab.focus({ preventScroll: true });
          activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
        return;
      }
      if (dir === 'right') {
        const firstMain = mainPanel ? [...mainPanel.querySelectorAll('[data-focusable]')].find(isFocusableShown) : null;
        if (firstMain) {
          firstMain.focus({ preventScroll: true });
          firstMain.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
        return;
      }
      return;
    }
    // Pestañas laterales del Admin (.admin-sidebar)
    if (sidebar && sidebar.contains(cur)) {
      const tabs = [...sidebar.querySelectorAll('.admin-tab-btn[data-focusable]')].filter(isFocusableShown);
      const tabIdx = tabs.indexOf(cur);
      if (dir === 'up') {
        if (tabIdx > 0) {
          tabs[tabIdx - 1].focus({ preventScroll: true });
          tabs[tabIdx - 1].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        } else if (backBtn) {
          backBtn.focus({ preventScroll: true });
          backBtn.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
        return;
      }
      if (dir === 'down') {
        if (tabIdx !== -1 && tabIdx < tabs.length - 1) {
          tabs[tabIdx + 1].focus({ preventScroll: true });
          tabs[tabIdx + 1].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
        return;
      }
      if (dir === 'right') {
        const mainItems = mainPanel ? [...mainPanel.querySelectorAll('[data-focusable]')].filter(isFocusableShown) : [];
        if (mainItems.length) {
          const curRect = cur.getBoundingClientRect();
          const target = mainItems.reduce((best, item) => {
            const r = item.getBoundingClientRect();
            const dist = Math.abs((r.top + r.height / 2) - (curRect.top + curRect.height / 2));
            return !best || dist < best.dist ? { item, dist } : best;
          }, null)?.item || mainItems[0];
          target?.focus({ preventScroll: true });
          target?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
        return;
      }
      return;
    }
    // Dentro del panel principal (.admin-main)
    if (mainPanel && mainPanel.contains(cur)) {
      if (dir === 'left') {
        const curRect = cur.getBoundingClientRect();
        const mainItems = [...mainPanel.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
        const hasLeftSibling = mainItems.some(el => {
          if (el === cur) return false;
          const r = el.getBoundingClientRect();
          return r.right <= curRect.left + 15 && Math.abs((r.top + r.height / 2) - (curRect.top + curRect.height / 2)) < curRect.height * 0.8;
        });
        if (!hasLeftSibling) {
          const activeTab = sidebar?.querySelector('.admin-tab-btn.is-active[data-focusable]') || sidebar?.querySelector('.admin-tab-btn[data-focusable]');
          if (activeTab) {
            activeTab.focus({ preventScroll: true });
            activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
            return;
          }
        }
      }
    }
  }

  // 3.5 Navegación dedicada en la barra de tareas / subidas global
  const curUploadBar = cur.closest('.admin-global-upload-bar');
  if (curUploadBar) {
    const isMax = curUploadBar.classList.contains('is-maximized');
    const headerBtns = [...curUploadBar.querySelectorAll('.admin-uploads-header [data-focusable]')].filter(isFocusableShown);
    const listBtns = [...curUploadBar.querySelectorAll('.admin-uploads-list [data-focusable]')].filter(isFocusableShown);
    const bottomBtns = [...curUploadBar.querySelectorAll('#upload-bar-btn-hide-left, #upload-bar-btn-toggle-max, #upload-bar-btn-stop-all, [data-clear-finished], #upload-bar-btn-hide-right')].filter(isFocusableShown);
    const isInHeader = headerBtns.includes(cur), isInBottom = bottomBtns.includes(cur), isInList = listBtns.includes(cur);
    if (!isInHeader && !isInBottom && !isInList && dir !== 'up') {
      // Respaldo: botones sueltos de la barra. Izq/der recorre todos; abajo va al pie.
      const all = [...curUploadBar.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
      const i = all.indexOf(cur);
      if (dir === 'down') bottomBtns.find(b => b !== cur)?.focus({ preventScroll: true });
      else if (all.length > 1) all[dir === 'left' ? (i > 0 ? i - 1 : all.length - 1) : (i < all.length - 1 ? i + 1 : 0)]?.focus({ preventScroll: true });
      return;
    }
    if (dir === 'left' || dir === 'right') {
      const group = isInHeader ? headerBtns : isInBottom ? bottomBtns : listBtns;
      const idx = group.indexOf(cur);
      if (idx !== -1 && group.length > 1) {
        const nextIdx = dir === 'left' ? (idx > 0 ? idx - 1 : group.length - 1) : (idx < group.length - 1 ? idx + 1 : 0);
        group[nextIdx]?.focus({ preventScroll: true });
      }
      return;
    }
    if (dir === 'down') {
      if (isInHeader) {
        (listBtns[0] || bottomBtns[0])?.focus({ preventScroll: true });
      } else if (isInList) {
        const curRow = cur.closest('.admin-upload-bar-inner');
        const rows = [...curUploadBar.querySelectorAll('.admin-upload-bar-inner')];
        const rIdx = rows.indexOf(curRow);
        const nextBtn = (rIdx >= 0 && rIdx < rows.length - 1) ? rows[rIdx + 1].querySelector('[data-focusable]:not([disabled])') : null;
        if (nextBtn) {
          nextBtn.focus({ preventScroll: true });
          nextBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        } else {
          bottomBtns[0]?.focus({ preventScroll: true });
        }
      }
      return;
    }
    if (dir === 'up') {
      if (isInBottom) {
        const rows = [...curUploadBar.querySelectorAll('.admin-upload-bar-inner')];
        const lastBtn = rows[rows.length - 1]?.querySelector('[data-focusable]:not([disabled])');
        if (lastBtn) {
          lastBtn.focus({ preventScroll: true });
          lastBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          return;
        }
        headerBtns[0]?.focus({ preventScroll: true });
      } else if (isInList) {
        const curRow = cur.closest('.admin-upload-bar-inner');
        const rows = [...curUploadBar.querySelectorAll('.admin-upload-bar-inner')];
        const rIdx = rows.indexOf(curRow);
        const prevBtn = (rIdx > 0) ? rows[rIdx - 1].querySelector('[data-focusable]:not([disabled])') : null;
        if (prevBtn) {
          prevBtn.focus({ preventScroll: true });
          prevBtn.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
          return;
        }
        headerBtns[0]?.focus({ preventScroll: true });
      }
      if (isInHeader || !isMax) {
        const ret = document.querySelector('.category-grid .lib-card.dpad-focused, .category-grid .lib-card[data-focusable], .row-track .lib-card.dpad-focused, .row-track .lib-card[data-focusable], .admin-main [data-focusable], .detail [data-focusable], .home-nav-item.active, [data-focusable]');
        if (ret && !curUploadBar.contains(ret)) {
          ret.focus({ preventScroll: true });
          ret.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
      }
      return;
    }
    return;
  }

  if (cur.id === 'btn-show-upload-bar') {
    if (dir === 'up') {
      const returnTarget = document.querySelector('.category-grid .lib-card[data-focusable], .row-track .lib-card[data-focusable], .admin-main [data-focusable], .detail [data-focusable], .home-nav-item.active, [data-focusable]');
      if (returnTarget && returnTarget !== cur) {
        returnTarget.focus({ preventScroll: true });
        returnTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
      }
      return;
    }
    return;
  }

  // 3.85 Pantalla de eventos deportivos (.sports-events-screen)
  const sportsScreen = cur.closest('.sports-events-screen');
  if (sportsScreen) {
    const headerBtns = [...sportsScreen.querySelectorAll('.sports-events-header [data-focusable]')].filter(isFocusableShown);
    const eventCards = [...sportsScreen.querySelectorAll('.sports-events-main .sports-event-card[data-focusable]')].filter(isFocusableShown);
    const isInHeader = headerBtns.includes(cur);
    if (isInHeader) {
      const idx = headerBtns.indexOf(cur);
      if (dir === 'left' && idx > 0) { headerBtns[idx - 1].focus({ preventScroll: true }); return; }
      if (dir === 'right' && idx < headerBtns.length - 1) { headerBtns[idx + 1].focus({ preventScroll: true }); return; }
      if (dir === 'down' && eventCards.length) {
        eventCards[0].focus({ preventScroll: true });
        eventCards[0].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
      return;
    }
    const cardIdx = eventCards.indexOf(cur);
    if (cardIdx !== -1) {
      if (dir === 'up') {
        if (cardIdx > 0) {
          eventCards[cardIdx - 1].focus({ preventScroll: true });
          eventCards[cardIdx - 1].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          return;
        }
        const backBtn = sportsScreen.querySelector('#sports-back');
        if (backBtn) { backBtn.focus({ preventScroll: true }); return; }
        headerBtns[0]?.focus({ preventScroll: true });
        return;
      }
      if (dir === 'down' && cardIdx < eventCards.length - 1) {
        eventCards[cardIdx + 1].focus({ preventScroll: true });
        eventCards[cardIdx + 1].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
      return;
    }
  }

  // 4. Navegación espacial general para modales y formularios
  const curRect = cur.getBoundingClientRect();
  const c = { x: curRect.left + curRect.width / 2, y: curRect.top + curRect.height / 2 };

  let best = null;
  let bestScore = Infinity;
  const isHoriz = dir === 'left' || dir === 'right';

  for (const el of items) {
    if (el === cur) continue;
    const r = el.getBoundingClientRect();
    const p = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    if (dir === 'left' && dx >= -5) continue;
    if (dir === 'right' && dx <= 5) continue;
    if (dir === 'up' && dy >= -5) continue;
    if (dir === 'down' && dy <= 5) continue;
    const yOverlap = Math.max(0, Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top));
    const xOverlap = Math.max(0, Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left));
    let score;
    if (isHoriz) {
      const sameRow = yOverlap > Math.min(curRect.height, r.height) * 0.25;
      const rowPenalty = sameRow ? 0 : 50000;
      score = Math.abs(dx) + Math.abs(dy) * 2 + (sameRow ? 0 : 2000);
    } else {
      const sameCol = xOverlap > Math.min(curRect.width, r.width) * 0.25;
      const colPenalty = sameCol ? 0 : 50000;
      score = Math.abs(dy) + Math.abs(dx) * 4 + colPenalty;
    }
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }

  if (!best) {
    for (const el of items) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      const p = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      const dx = p.x - c.x;
      const dy = p.y - c.y;
      if (dir === 'left' && dx >= -5) continue;
      if (dir === 'right' && dx <= 5) continue;
      if (dir === 'up' && dy >= -5) continue;
      if (dir === 'down' && dy <= 5) continue;
      const score = Math.abs(dx) + Math.abs(dy);
      if (score < bestScore) { bestScore = score; best = el; }
    }
  }

  focusCenter(best);
}

export function initDpad() {
  if (initialized) return;
  initialized = true;

  // Sincronizar foco TV con clase dpad-focused
  document.addEventListener('focusin', (e) => {
    e.target?.classList?.add('dpad-focused');
  });
  document.addEventListener('focusout', (e) => {
    e.target?.classList?.remove('dpad-focused');
  });

  // Integración con botón físico Atrás de Android / Fire TV vía Capacitor
  try {
    App.addListener('backButton', () => {
      const handled = handleBack();
      if (!handled) {
        App.exitApp();
      }
    });
  } catch (_) {}

  // Integración con botón "Atrás" del ratón en PC (e.button === 3 / Navegador Atrás)
  // Se aplica un antirrebote de 350 ms para evitar que los eventos consecutivos
  // pointerup, mouseup y auxclick del navegador disparen dos o tres veces el retroceso.
  let lastMouseBackAt = 0;
  const onMouseBack = (e) => {
    if (e.button === 3) {
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now - lastMouseBackAt > 350) {
        lastMouseBackAt = now;
        handleBack();
      }
    }
  };
  window.addEventListener('mouseup', onMouseBack, true);
  window.addEventListener('auxclick', onMouseBack, true);
  window.addEventListener('pointerup', onMouseBack, true);

  // Soporte para botón "Atrás" de navegación en navegador de escritorio (popstate)
  window.addEventListener('popstate', (e) => {
    if (handleBack()) {
      e.preventDefault();
      try {
        window.history.pushState(null, '', window.location.href);
      } catch (_) {}
    }
  });
  try {
    if (window.history && window.history.pushState) {
      window.history.pushState(null, '', window.location.href);
    }
  } catch (_) {}

  document.addEventListener('keyup', (e) => {
    const isOk = e.key === 'Enter' || e.key === ' ' || e.keyCode === 13 || e.keyCode === 23;
    if (isOk && activePlayerController?.onSelectUp && document.querySelector('.player')) activePlayerController.onSelectUp(e);
  });
  installModalFocusGuard();

  document.addEventListener('keydown', (e) => {
    // Tecla Atrás en Fire TV / Android TV / mandos / teclados
    const isBackKey =
      e.key === 'Escape' ||
      e.key === 'GoBack' ||
      e.key === 'Back' ||
      e.keyCode === 4 ||
      (e.key === 'Backspace' && !['INPUT', 'TEXTAREA'].includes(e.target.tagName));
    if (isBackKey) {
      const handled = handleBack();
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    // Tecla Menú físico (tres rayas / ContextMenu / KEYCODE_MENU 82) en Android TV
    if (typeof isMenuKey === 'function' && isMenuKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      if (document.querySelector('.pc-context-menu')) {
        handleBack();
      } else if (typeof openContextMenuForFocusedElement === 'function') {
        openContextMenuForFocusedElement();
      }
      return;
    }
    if (e.defaultPrevented) return;
    // Si el reproductor de vídeo está abierto y no hay un modal encima, delegar control al reproductor
    if (activePlayerController && document.querySelector('.player') && !document.querySelector('.settings-overlay, .player-tracks-overlay, .player-next-up')) {
      // 1. Tecla PLAY / PAUSE física del mando a distancia
      const isPlayPauseKey = e.key === 'MediaPlayPause' || e.key === 'MediaPlay' || e.key === 'MediaPause' ||
        e.key === 'Play' || e.key === 'Pause' || e.key === 'ToggleMediaPlayPause' ||
        e.keyCode === 179 || e.keyCode === 85 || e.keyCode === 126 || e.keyCode === 127 || e.keyCode === 250 || e.keyCode === 19;
      if (isPlayPauseKey) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof activePlayerController.onPlayPause === 'function') {
          activePlayerController.onPlayPause();
        } else {
          activePlayerController.onSelect?.();
        }
        return;
      }
      // 2. Tecla FORWARD física del mando (adelantar segundos configurados)
      const isForwardKey = e.key === 'MediaFastForward' || e.key === 'FastForward' ||
        e.key === 'MediaTrackNext' || e.key === 'MediaSkipForward' || e.key === 'MediaStepForward' ||
        e.keyCode === 228 || e.keyCode === 90 || e.keyCode === 178 || e.keyCode === 87 || e.keyCode === 176 || e.keyCode === 272 || e.keyCode === 274;
      if (isForwardKey) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof activePlayerController.onForward === 'function') {
          activePlayerController.onForward();
        } else {
          activePlayerController.onRight?.();
        }
        return;
      }
      // 3. Tecla REWIND física del mando (retroceder segundos configurados)
      const isRewindKey = e.key === 'MediaRewind' || e.key === 'Rewind' ||
        e.key === 'MediaTrackPrevious' || e.key === 'MediaSkipBackward' || e.key === 'MediaStepBackward' ||
        e.keyCode === 227 || e.keyCode === 89 || e.keyCode === 177 || e.keyCode === 88 || e.keyCode === 273 || e.keyCode === 275;
      if (isRewindKey) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof activePlayerController.onRewind === 'function') {
          activePlayerController.onRewind();
        } else {
          activePlayerController.onLeft?.();
        }
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        activePlayerController.onLeft?.();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        activePlayerController.onRight?.();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        activePlayerController.onUp?.();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activePlayerController.onDown?.();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ' || e.keyCode === 13 || e.keyCode === 23) {
        e.preventDefault();
        // Reproductor web: distingue OK corto (pulsar) de OK mantenido (modo desplazamiento)
        if (activePlayerController.onSelectDown) activePlayerController.onSelectDown(e);
        else activePlayerController.onSelect?.();
        return;
      }
    }
    // Fuera del reproductor, PLAY/PAUSE del mando actúa como OK
    const isPlayPauseOutside = e.key === 'MediaPlayPause' || e.key === 'MediaPlay' || e.key === 'MediaPause' ||
      e.key === 'Play' || e.key === 'Pause' || e.key === 'ToggleMediaPlayPause' ||
      e.keyCode === 179 || e.keyCode === 85 || e.keyCode === 126 || e.keyCode === 127 || e.keyCode === 250;
    if (isPlayPauseOutside && !activePlayerController) {
      const el = document.activeElement;
      if (el && el !== document.body && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
        e.preventDefault();
        e.stopPropagation();
        el.click();
      }
      return;
    }
    const isTextInput = e.target.tagName === 'TEXTAREA' || (e.target.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'range'].includes(e.target.type));
    const isRange = e.target.tagName === 'INPUT' && e.target.type === 'range';
    const isCheckOrRadio = e.target.tagName === 'INPUT' && (e.target.type === 'checkbox' || e.target.type === 'radio');
    const map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    if (map[e.key]) {
      if (document.activeElement?.tagName === 'VIDEO') return;
      // Si está en un input de texto o en un slider de tamaño, izquierda y derecha controlan el input
      if ((isTextInput && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) || (isRange && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) return;
      e.preventDefault();
      move(map[e.key]);
    } else if (e.key === 'Enter' || e.key === 'Select' || e.keyCode === 13 || e.keyCode === 23) {
      if (isCheckOrRadio) {
        e.preventDefault();
        e.target.click();
      } else if (isTextInput) {
        // En inputs de texto, Enter activa el submit del formulario si existe
        const form = e.target.closest('form');
        if (form) {
          e.preventDefault();
          const submitBtn = form.querySelector('button[type="submit"]') || form.querySelector('button');
          if (submitBtn) submitBtn.click();
          else form.requestSubmit?.();
        }
      } else if (document.activeElement?.tagName === 'SELECT') {
        // Los <select> nativos no se abren con click() en Android TV: usamos un selector propio
        e.preventDefault();
        e.stopPropagation();
        openSelectPicker(document.activeElement);
      } else if (document.activeElement?.hasAttribute('data-focusable') || document.activeElement?.getAttribute('role') === 'button') {
        e.preventDefault();
        document.activeElement.click();
      }
    }
  });
}

export function focusFirst(sel = '[data-focusable]') {
  setTimeout(() => {
    const el = document.querySelector(sel);
    if (el) {
      el.focus();
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    }
  }, 50);
}
