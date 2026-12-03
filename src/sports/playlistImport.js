// src/sports/playlistImport.js
// URLs personalizadas que son listas JSON o M3U: se descargan, se leen (playlistParser.js) y se muestran
// como lista propia de TGVideo, navegable con el mando. Si la lista tiene muchos grupos (group-title,
// categorías del JSON), primero se elige el grupo. Al elegir una entrada se abre con el lanzador de
// eventos de siempre (openEvent): varias señales → selector; directos con sus cabeceras → ExoPlayer.
// Una entrada que a su vez es otra lista (.m3u/.json) se abre como sublista.
import { fetchPageHtml } from './webExtractor.js';
import { classifyLink } from './eventsParser.js';
import { looksLikePlaylistUrl, isAmbiguousM3u8, parsePlaylist } from './playlistParser.js';

const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 9000;
const NATIVE_READ_TIMEOUT_MS = 20000; // listas grandes (TDTChannels JSON ≈ 500 KB)
const GROUP_STEP_MIN_ITEMS = 40;   // con menos entradas se muestra todo directamente
const MAX_RENDER = 600;            // tope de filas pintadas a la vez (rendimiento en Android TV)
const cache = new Map();

const KIND_ICON = { hls: '📡', file: '🎬', iframe: '▶️', acestream: '🔺', telegram: '✈️', youtube: '▶️', twitch: '🟣', web: '🌐' };

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isNative() {
  return Boolean(window.Capacitor?.isNativePlatform?.());
}

/** ¿Merece la pena comprobar si esta URL es una lista? (sin descargar nada) */
export function mayBePlaylist(url) {
  if (looksLikePlaylistUrl(url) || isAmbiguousM3u8(url)) return true;
  // Webs sin extensión (pastebin/raw, acortadores, gists…): solo en la APK, donde la descarga es rápida
  const c = classifyLink(url);
  if (c.kind !== 'web') return false;
  return isNative() || /(raw|playlist|lista|list|m3u|json|paste|gist)/i.test(url);
}

/** Icono para la tarjeta de la URL personalizada. */
export function playlistIcon(url) {
  return looksLikePlaylistUrl(url) ? '📋' : '';
}

function withTimeout(ms) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctl?.abort(), ms);
  return { signal: ctl?.signal, done: () => clearTimeout(t) };
}

/** Descarga directa en el navegador (solo funciona si el servidor de la lista permite CORS). */
async function fetchDirect(url, ms) {
  const to = withTimeout(ms);
  try {
    const res = await fetch(url, { signal: to.signal, credentials: 'omit' });
    return res.ok ? await res.text() : '';
  } catch (_) {
    return '';
  } finally {
    to.done();
  }
}

/** Función propia de Vercel (/api/playlist): descarga la lista desde el servidor, sin CORS. */
async function fetchViaApi(url, ms) {
  const to = withTimeout(ms);
  try {
    const res = await fetch(`/api/playlist?url=${encodeURIComponent(url)}`, { signal: to.signal, credentials: 'omit' });
    if (res.ok) return { text: await res.text(), error: '' };
    let error = '';
    try { error = (await res.json())?.error || ''; } catch (_) {}
    return { text: '', error: error || `HTTP ${res.status}`, status: res.status };
  } catch (_) {
    return { text: '', error: '' };
  } finally {
    to.done();
  }
}

/** APK: descarga nativa (sin CORS) pidiendo siempre texto, sea cual sea el Content-Type. */
async function fetchNative(url) {
  const http = window.Capacitor?.Plugins?.CapacitorHttp;
  if (!http?.get) return fetchPageHtml(url, FETCH_TIMEOUT_MS);
  try {
    const res = await http.get({
      url,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'application/json, audio/x-mpegurl, application/vnd.apple.mpegurl, text/plain, */*',
      },
      responseType: 'text',
      connectTimeout: FETCH_TIMEOUT_MS,
      readTimeout: NATIVE_READ_TIMEOUT_MS,
    });
    if (res?.status && res.status >= 400) return '';
    const d = res?.data;
    if (typeof d === 'string') return d;
    return d ? JSON.stringify(d) : '';
  } catch (_) {
    return fetchPageHtml(url, FETCH_TIMEOUT_MS);
  }
}

let lastFetchError = '';

async function fetchText(url) {
  lastFetchError = '';
  if (isNative()) return fetchNative(url);
  // Web: 1) directo (si hay CORS), 2) función propia /api/playlist, 3) proxies públicos
  const direct = await fetchDirect(url, isAmbiguousM3u8(url) ? 4000 : 6000);
  if (direct) return direct;
  const api = await fetchViaApi(url, 15000);
  if (api.text) return api.text;
  // 415 = es un directo HLS o una web: no se pierde tiempo en proxies
  if (api.status === 415) return '';
  if (api.error) lastFetchError = api.error;
  if (isAmbiguousM3u8(url)) return '';
  return fetchPageHtml(url, FETCH_TIMEOUT_MS);
}

/** Descarga y lee una lista. Devuelve { format, events, reason }. */
export async function readPlaylist(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { format: hit.format, events: hit.events, reason: '' };
  let text = '';
  try { text = await fetchText(url); } catch (_) {}
  if (!text) return { format: '', events: [], reason: lastFetchError ? `No se pudo descargar la lista (${lastFetchError})` : 'No se pudo descargar la lista' };
  const { format, events } = parsePlaylist(text, url);
  if (format === 'hls') return { format, events: [], reason: '' };
  if (!format) return { format, events: [], reason: 'El contenido no es una lista JSON ni M3U' };
  if (!events.length) return { format, events: [], reason: `La lista ${format.toUpperCase()} no tiene enlaces` };
  cache.set(url, { at: Date.now(), format, events });
  return { format, events, reason: '' };
}

function showNotice(text) {
  let el = document.getElementById('sports-listing-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sports-listing-notice';
    el.className = 'sports-listing-notice';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 6000);
}

function overlayShell(title) {
  const ov = document.createElement('div');
  ov.className = 'admin-modal-overlay sports-links-overlay sports-listing-overlay sports-playlist-overlay';
  ov.innerHTML = `
    <div class="admin-modal-card sports-links-card" role="dialog" aria-label="${esc(title)}">
      <div class="sports-links-head">
        <div>
          <h2>${esc(title)}</h2>
          <p class="sports-listing-sub"></p>
        </div>
      </div>
      <div class="sports-links-list sports-listing-list"></div>
      <div class="sports-links-actions"></div>
    </div>`;
  document.body.appendChild(ov);
  return ov;
}

function showLoading(title, host) {
  const prevFocus = document.activeElement;
  const state = { cancelled: false };
  const ov = overlayShell(title);
  ov.querySelector('.sports-listing-sub').textContent = `Leyendo la lista de ${host}…`;
  ov.querySelector('.sports-listing-list').outerHTML =
    '<div class="sports-listing-loading"><span class="sports-listing-spinner" aria-hidden="true"></span> Descargando la lista, un momento…</div>';
  ov.querySelector('.sports-links-actions').innerHTML = '<button type="button" class="btn-secondary" id="sports-links-close" data-focusable>Cancelar</button>';
  ov.querySelector('#sports-links-close').onclick = () => {
    state.cancelled = true;
    ov.remove();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  setTimeout(() => ov.querySelector('#sports-links-close')?.focus(), 60);
  return { close: () => ov.remove(), state, prevFocus };
}

function groupsOf(events) {
  const map = new Map();
  for (const ev of events) {
    const g = ev.competition || 'Sin grupo';
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(ev);
  }
  return [...map.entries()].map(([name, list]) => ({ name, list }));
}

function kindIcon(ev) {
  if (ev.links.length > 1) return '📶';
  return KIND_ICON[classifyLink(ev.links[0]).kind] || '🔗';
}

/**
 * Muestra la lista. onPick(ev) abre una entrada. Atrás/Cerrar: en la vista de un grupo vuelve a los
 * grupos; en la vista principal cierra.
 * view (opcional): objeto donde se recuerda el grupo y la entrada abiertos para volver a ellos
 * (al salir del reproductor o del aviso de error se reabre la lista en el mismo sitio).
 */
export function showPlaylist({ title, host, format, events, onPick, prevFocus, view = null }) {
  const ov = overlayShell(title);
  const sub = ov.querySelector('.sports-listing-sub');
  const listEl = ov.querySelector('.sports-links-list');
  const actions = ov.querySelector('.sports-links-actions');
  const groups = groupsOf(events);
  const useGroups = groups.length > 1 && events.length >= GROUP_STEP_MIN_ITEMS;
  let groupScroll = 0;
  let lastGroupIdx = Number.isInteger(view?.group) ? view.group : 0;

  const close = (restore = true) => {
    ov.remove();
    if (restore) { try { prevFocus?.focus?.(); } catch (_) {} }
  };

  const renderGroups = () => {
    sub.textContent = `${events.length} entradas · ${groups.length} grupos · ${format.toUpperCase()} · ${host}`;
    listEl.innerHTML = `
      <button type="button" class="sports-link-item sports-listing-item" data-focusable data-group="-1">
        <span class="sports-link-icon">📚</span>
        <span class="sports-listing-main"><span class="sports-link-label">Todas las entradas</span></span>
        <span class="sports-link-host">${events.length}</span>
      </button>
      ${groups.map((g, i) => `
        <button type="button" class="sports-link-item sports-listing-item" data-focusable data-group="${i}">
          <span class="sports-link-icon">📁</span>
          <span class="sports-listing-main"><span class="sports-link-label">${esc(g.name)}</span></span>
          <span class="sports-link-host">${g.list.length}</span>
        </button>`).join('')}`;
    actions.innerHTML = '<button type="button" class="btn-secondary" id="sports-links-close" data-focusable>Cerrar</button>';
    actions.querySelector('#sports-links-close').onclick = () => { if (view) view.closed = true; close(true); };
    if (view) { view.group = null; view.item = null; }
    listEl.querySelectorAll('[data-group]').forEach(btn => {
      btn.onclick = () => {
        groupScroll = listEl.scrollTop;
        lastGroupIdx = Number(btn.dataset.group);
        openGroup(lastGroupIdx, null);
      };
    });
    listEl.scrollTop = groupScroll;
    setTimeout(() => (listEl.querySelector(`[data-group="${lastGroupIdx}"]`) || listEl.querySelector('[data-group]'))?.focus({ preventScroll: false }), 40);
  };

  const openGroup = (idx, focusIdx) => {
    const g = idx < 0 ? { name: 'Todas las entradas', list: events } : groups[idx];
    if (!g) return renderGroups();
    if (view) view.group = idx;
    renderItems(g.list, g.name, focusIdx);
  };

  const renderItems = (list, groupName, focusIdx = null) => {
    const shown = list.slice(0, MAX_RENDER);
    const more = list.length - shown.length;
    sub.textContent = `${groupName ? `${groupName} · ` : ''}${list.length} entradas · ${format.toUpperCase()} · ${host}${more > 0 ? ` · se muestran ${MAX_RENDER}` : ''}`;
    listEl.innerHTML = shown.map((ev, i) => `
      <button type="button" class="sports-link-item sports-listing-item is-playable" data-focusable data-idx="${i}">
        ${ev.logo
          ? `<img class="sports-playlist-logo" src="${esc(ev.logo)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'sports-link-icon',textContent:'${kindIcon(ev)}'}))">`
          : `<span class="sports-link-icon">${kindIcon(ev)}</span>`}
        <span class="sports-listing-main">
          <span class="sports-link-label">${esc(ev.title)}</span>
          ${!useGroups && ev.competition ? `<span class="sports-listing-comp">${esc(ev.competition)}</span>` : ''}
        </span>
        <span class="sports-link-host">${esc([ev.time, ev.links.length > 1 ? `${ev.links.length} señales` : ''].filter(Boolean).join(' · '))}</span>
      </button>`).join('');
    actions.innerHTML = useGroups
      ? '<button type="button" class="btn-secondary" id="sports-links-close" data-focusable>← Grupos</button>'
      : '<button type="button" class="btn-secondary" id="sports-links-close" data-focusable>Cerrar</button>';
    actions.querySelector('#sports-links-close').onclick = () => {
      if (useGroups) return renderGroups();
      if (view) view.closed = true;
      close(true);
    };
    listEl.querySelectorAll('[data-idx]').forEach(btn => {
      btn.onclick = () => {
        const ev = shown[Number(btn.dataset.idx)];
        if (view) { view.item = Number(btn.dataset.idx); view.closed = false; }
        close(false);
        if (ev) onPick?.(ev);
      };
    });
    listEl.scrollTop = 0;
    setTimeout(() => {
      const target = (Number.isInteger(focusIdx) && listEl.querySelector(`[data-idx="${focusIdx}"]`)) || listEl.querySelector('[data-idx]');
      target?.focus();
      if (Number.isInteger(focusIdx)) target?.scrollIntoView?.({ block: 'center' });
    }, 40);
  };

  // Reapertura tras ver un canal: mismo grupo y misma entrada
  if (view && Number.isInteger(view.item) && (!useGroups || Number.isInteger(view.group))) {
    if (useGroups) openGroup(view.group, view.item);
    else renderItems(events, '', view.item);
  } else if (useGroups) renderGroups();
  else renderItems(events, '');
}

/**
 * Intenta abrir la URL como lista JSON/M3U. Devuelve true si se ha encargado (lista mostrada, aviso de
 * error o cancelada) y false si no es una lista (web normal o directo HLS) y hay que seguir como siempre.
 * onPick(ev) recibe { title, time, competition, links[], headers{url: {...}} }.
 */
export async function tryOpenPlaylist({ url, title, host, onPick, view = null }) {
  if (!mayBePlaylist(url)) return false;
  // Reapertura de la misma lista (volver del reproductor): sin descargar de nuevo
  if (view?.res && view.url === url && view.res.events?.length) {
    showPlaylist({ title: view.title || title, host, format: view.res.format, events: view.res.events, onPick: view.pick || onPick, prevFocus: document.activeElement, view });
    return true;
  }
  const strong = looksLikePlaylistUrl(url);
  const cached = cache.get(url);
  const fresh = cached && Date.now() - cached.at < CACHE_TTL_MS;
  // Las URLs dudosas (webs, .m3u8) se comprueban sin pantalla de espera para no molestar si no son listas
  const loading = !fresh && strong ? showLoading(title, host) : null;
  let res = { format: '', events: [], reason: '' };
  try {
    res = await readPlaylist(url);
  } catch (err) {
    res.reason = err?.message || String(err);
  }
  if (loading) {
    if (loading.state.cancelled) return true;
    loading.close();
  }
  if (!res.events.length) {
    if (strong) {
      showNotice(`No se pudo abrir la lista: ${res.reason || 'sin entradas'}.`);
      return true;
    }
    return false;
  }
  const pick = (ev) => {
    // Entrada que es otra lista → sublista
    if (ev.links.length === 1 && looksLikePlaylistUrl(ev.links[0])) {
      tryOpenPlaylist({ url: ev.links[0], title: ev.title, host, onPick, view });
      return;
    }
    onPick?.(ev);
  };
  if (view) {
    // Lista nueva (o sublista): se recuerda para reabrirla en el mismo grupo/entrada
    if (view.url !== url) { view.group = null; view.item = null; }
    Object.assign(view, { url, title, res: { format: res.format, events: res.events }, pick, closed: false });
  }
  showPlaylist({ title, host, format: res.format, events: res.events, onPick: pick, prevFocus: loading?.prevFocus || document.activeElement, view });
  return true;
}
