// src/ui/externalsState.js
// Memoria de navegación de la pestaña Externo: canal abierto, búsqueda dentro del canal,
// última ficha consultada y posición de scroll del listado de canales.
// Se conserva en memoria durante la sesión y por perfil.

const state = {
  profileId: null,
  view: 'list',        // 'list' | 'grid' | 'detail'
  row: null,           // objeto row de la cuadrícula externa (incluye _savedSearch)
  titleId: null,       // última ficha abierta dentro del canal
  title: null,
  listScroll: { win: 0, main: 0 },
};

let suppressScrollUntil = 0;
let scrollListenerInstalled = false;

export function externalRowKey(row) {
  return String(row?.channel?.id ?? row?.channel?.channelId ?? row?.id ?? '').replace(/^ext-/, '');
}

export function isExternalRow(row) {
  return Boolean(row && (row.isExternal || String(row.id || '').startsWith('ext-')));
}

function setProfile(profile) {
  const pid = profile?.id ?? null;
  if (state.profileId != null && String(state.profileId) !== String(pid)) {
    clearExternalsState();
  }
  state.profileId = pid;
}

/** Se llama al abrir (o volver a) la cuadrícula de un canal externo. */
export function rememberExternalGrid(profile, row) {
  if (!isExternalRow(row)) return;
  setProfile(profile);
  if (state.row && externalRowKey(state.row) !== externalRowKey(row)) {
    state.titleId = null;
    state.title = null;
  }
  state.view = 'grid';
  state.row = row;
}

/** Se llama al abrir una ficha desde la cuadrícula de un canal externo. */
export function rememberExternalDetail(profile, row, title) {
  if (!isExternalRow(row) || !title) return;
  setProfile(profile);
  state.view = 'detail';
  state.row = row;
  state.titleId = title.id ?? null;
  state.title = title;
}

/** Devuelve el estado guardado para este perfil, o null. */
export function getExternalsState(profile) {
  if (state.profileId == null || String(state.profileId) !== String(profile?.id ?? '')) return null;
  return state;
}

export function clearExternalsState() {
  state.view = 'list';
  state.row = null;
  state.titleId = null;
  state.title = null;
  state.listScroll = { win: 0, main: 0 };
}

/** Olvida el canal si es el que estaba guardado (p. ej. al quitarlo de la biblioteca). */
export function forgetExternalChannel(channelId) {
  if (!state.row) return;
  const key = String(channelId ?? '').replace(/^ext-/, '');
  if (key && externalRowKey(state.row) === key) {
    state.view = 'list';
    state.row = null;
    state.titleId = null;
    state.title = null;
  }
}

function captureListScroll() {
  if (Date.now() < suppressScrollUntil) return;
  if (!document.querySelector('#externals-view-mount .externals-view-container')) return;
  const main = document.querySelector('.home-main');
  state.listScroll = {
    win: Math.max(0, window.scrollY || 0),
    main: Math.max(0, main?.scrollTop || 0),
  };
}

/** Instala (una sola vez) el seguimiento del scroll del listado de canales. */
export function trackExternalListScroll() {
  suppressScrollUntil = Date.now() + 600;
  if (scrollListenerInstalled) return;
  scrollListenerInstalled = true;
  document.addEventListener('scroll', captureListScroll, { capture: true, passive: true });
}

export function hasSavedListScroll() {
  return state.listScroll.win > 0 || state.listScroll.main > 0;
}

/** Restaura la posición de scroll del listado (varias pasadas por renders tardíos). */
export function restoreExternalListScroll() {
  const { win, main: mainTop } = state.listScroll;
  if (!win && !mainTop) return;
  suppressScrollUntil = Date.now() + 600;
  const apply = () => {
    const main = document.querySelector('.home-main');
    if (main && mainTop) main.scrollTop = mainTop;
    if (win) window.scrollTo(0, win);
  };
  apply();
  requestAnimationFrame(apply);
  setTimeout(apply, 150);
}
