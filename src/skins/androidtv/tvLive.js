// src/skins/androidtv/tvLive.js
// Actualizaciones en vivo del Inicio de la skin Android TV, pensadas para televisores lentos:
//  - Contadores rojos: si llega de otro equipo que ya se entró en una categoría, solo se cambia el
//    texto de las etiquetas (sin repintar nada).
//  - «Seguir viendo»: si llega progreso de otro equipo, se cambia SOLO esa fila y únicamente si su
//    contenido ha cambiado. Si el foco está en una fila se espera a que salga de ellas, para que la
//    pantalla no salte mientras se navega.
//  - Punto rojo de actualización (solo APK): una comprobación por sesión, 30 s después del arranque.
// Nada de esto hace lecturas nuevas a Telegram: usa lo que ya trae la sincronización del perfil.
import { buildHomeRows } from '../../ui/home.js';
import { checkForUpdate } from '../../core/updateCheck.js';
import { isAndroidApp } from '../../core/platform.js';
import { tvCardHtml, hydrateCards, bindCards, esc } from './tvShared.js';

const UPDATE_CHECK_DELAY_MS = 30000;
let homeCtx = null;          // contexto del último Inicio pintado
let recountBadges = null;    // función de tvSkin.js que recalcula los contadores
let lastContinueSig = '';
let pendingContinue = null;
let updateAvailable = false;
let updateCheckStarted = false;
let listenersBound = false;

/** tvSkin.js lo llama al pintar el Inicio. */
export function setTvHomeContext(ctx, { recount, continueItems = [], progress = {} } = {}) {
  homeCtx = ctx;
  recountBadges = recount || null;
  pendingContinue = null;
  lastContinueSig = continueSig(continueItems, progress);
  bindListeners();
  scheduleUpdateCheck();
}

export const tvUpdateAvailable = () => updateAvailable;

function bindListeners() {
  if (listenersBound || typeof window === 'undefined') return;
  listenersBound = true;
  // tvSkinPrefs.mergeRemoteSeen lo emite solo si de verdad ha cambiado algo
  window.addEventListener('tgvideo:tv-seen-changed', () => {
    if (document.querySelector('.tv-home') && recountBadges) recountBadges();
  });
}

function continueSig(items = [], progress = {}) {
  return items.map(t => {
    const keys = (t.archivos || []).map(f => f.key);
    let best = 0;
    for (const k of keys) {
      const p = progress?.[k];
      if (p) best = Math.max(best, Number(p.updated_at || p.updatedAt || 0), Math.round(Number(p.current_time) || 0));
    }
    return `${t.id}:${best}`;
  }).join('|');
}

/**
 * Llamar cuando llega progreso de otro equipo. Devuelve true si la fila se ha actualizado (o queda
 * pendiente de hacerlo al salir el foco de las filas).
 */
export function updateTvContinueRow({ titles = [], progress = {}, profile, getNewsPrefs } = {}) {
  if (typeof document === 'undefined') return false;
  const root = document.querySelector('.tv-home');
  if (!root || !homeCtx || document.querySelector('.settings-overlay')) return false;
  const prefs = typeof getNewsPrefs === 'function' ? getNewsPrefs(profile) : {};
  const row = buildHomeRows(titles, progress, prefs).find(r => r.id === 'continue');
  const items = row?.items || [];
  const sig = continueSig(items, progress);
  if (sig === lastContinueSig) return false; // nada que cambiar: no se toca el DOM
  if (document.activeElement?.closest?.('.tv-row')) {
    // Navegando por las filas: se aplica cuando el foco salga de ellas (sin saltos)
    pendingContinue = { titles, items, progress, sig };
    if (!root._tvContinueWait) {
      root._tvContinueWait = true;
      root.addEventListener('focusin', (e) => {
        if (!pendingContinue || e.target?.closest?.('.tv-row')) return;
        const p = pendingContinue;
        pendingContinue = null;
        applyContinue(root, p);
      });
    }
    return true;
  }
  return applyContinue(root, { titles, items, progress, sig });
}

function applyContinue(root, { titles, items, progress, sig }) {
  if (!root.isConnected) return false;
  const news = root.querySelector('.tv-home-news');
  let section = root.querySelector('.tv-row[data-row-id="continue"]');
  if (!items.length) {
    section?.remove();
    lastContinueSig = sig;
    return true;
  }
  if (!section) {
    if (!news) return false; // caso raro (Inicio sin filas): se verá al volver a Inicio
    section = document.createElement('section');
    section.className = 'tv-row tv-row--continue';
    section.dataset.rowId = 'continue';
    section.innerHTML = `<h2 class="tv-row-title">${esc('Seguir viendo')}</h2><div class="tv-row-track"></div>`;
    news.prepend(section);
  }
  const track = section.querySelector('.tv-row-track');
  track.innerHTML = items.map(t => tvCardHtml(t, { rowId: 'continue', wide: true, progress })).join('');
  hydrateCards(section);
  const ctx = homeCtx;
  bindCards(section, titles, (t, card) => ctx.libraryViews.showDetail(ctx.tg, ctx.sync, ctx.profile, t, {
    fromRowId: card.dataset.row,
    fromCardIndex: [...card.parentElement.children].indexOf(card) + 1,
  }));
  lastContinueSig = sig;
  return true;
}

// ---------------------------------------------------------------- punto rojo de actualización
function scheduleUpdateCheck() {
  if (updateCheckStarted || !isAndroidApp()) return;
  updateCheckStarted = true;
  setTimeout(() => {
    checkForUpdate().then(info => {
      updateAvailable = Boolean(info?.hasUpdate);
      document.querySelectorAll('.tv-update-dot').forEach(dot => { dot.hidden = !updateAvailable; });
    }).catch(() => {});
  }, UPDATE_CHECK_DELAY_MS);
}
