// src/sports/eventsView.js
// Pantalla "Eventos": agenda deportiva del día sincronizada en "Eventos::Deportes::tgstorage".
// Permite reproducir streams directos (.m3u8, MP4), extraer señales de vídeo
// de webs enlazadas, ver reproductor web o añadir eventos manuales al canal central.
import { setBackHandler, registerPlayerController, unregisterPlayerController } from '../ui/dpad.js';
import { eventStatus, sortEventLinks } from './eventsParser.js';
import {
  fetchTodayEvents,
  getCachedEvents,
  loadPersistedEvents,
  isEventsCacheFresh,
  getDateRangeLabel,
  addManualEventToStorage,
  EVENTS_STORAGE_CHANNEL_TITLE,
} from './eventsSources.js';
import { openTelegramSourcesModal } from './eventsConfigModal.js';
import { openUrlSourcesModal } from './urlSourcesModal.js';
import { openGuideSourcesModal } from './guideSourcesModal.js';
import { playLiveUrl } from './livePlayer.js';
import { extractVideoFromWeb } from './webExtractor.js';
import { probeLink } from './frameCheck.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const KIND_ICON = {
  hls: '▶',
  file: '▶',
  iframe: '▶',
  youtube: '▶',
  twitch: '▶',
  telegram: '↗',
  acestream: '📡',
  web: '🌐',
};

const STATUS_GROUPS = [
  { id: 'live', label: '🔴 En directo' },
  { id: 'upcoming', label: '🕒 Próximos' },
  { id: 'finished', label: '✔ Finalizados' },
];

let lastFocusedKey = null;

function eventKey(ev) {
  return `${ev.time || 'hoy'}|${ev.title}`;
}

// window.open real, guardado al cargar el módulo: el reproductor web lo sustituye mientras está abierto
// (bloqueo de ventanas emergentes) y "Abrir en el navegador" no debe pasar por ese bloqueo.
const NATIVE_WINDOW_OPEN = typeof window !== 'undefined' && typeof window.open === 'function' ? window.open.bind(window) : null;

function isNativeApp() {
  return Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

/** Quita las cabeceras al estilo VLC/Kodi ("url|Referer=…") que no forman parte de la URL real. */
function cleanExternalUrl(url) {
  const raw = String(url || '').trim();
  const pipe = raw.indexOf('|');
  return pipe > 0 && /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw.slice(0, pipe) : raw;
}

function openExternal(url) {
  const target = cleanExternalUrl(url);
  if (!target) return false;
  if (isNativeApp()) {
    // APK: window.open(…, '_system') no hace nada sin el plugin Browser; navegar a otra web sí abre
    // el navegador del sistema (Capacitor deriva las URLs externas a Android).
    try { window.location.href = target; return true; } catch (_) { return false; }
  }
  // Sin 'noopener': con él Safari (iPhone) devuelve null aunque abra la pestaña y no se sabe si abrió.
  let w = null;
  try { w = (NATIVE_WINDOW_OPEN || window.open.bind(window))(target, '_blank'); } catch (_) { w = null; }
  if (w) {
    try { w.opener = null; } catch (_) {}
    return true;
  }
  // 'noopener' hace que algunos navegadores devuelvan null aunque abran la pestaña: se prueba con un enlace
  try {
    const a = document.createElement('a');
    a.href = target;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch (_) {}
  try { navigator.clipboard?.writeText?.(target); } catch (_) {}
  showNotice('El navegador ha bloqueado la pestaña nueva. Enlace copiado al portapapeles.');
  return false;
}

/**
 * Control con mando de las pantallas propias con clase .player (búsqueda y error): dpad.js manda OK y
 * flechas al "reproductor" activo, así que hay que mover el foco y pulsar los botones desde aquí.
 * Antes OK no hacía nada y "Abrir en el navegador" / "Probar otra señal" eran inalcanzables con el mando.
 */
function overlayController(ov, close) {
  const buttons = () => [...ov.querySelectorAll('button[data-focusable]')].filter(b => !b.disabled && b.offsetWidth + b.offsetHeight > 0);
  const move = (dir) => {
    const list = buttons();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement);
    const next = i < 0 ? 0 : (i + dir + list.length) % list.length;
    list[next].focus();
  };
  const select = () => {
    const el = document.activeElement;
    if (el && ov.contains(el) && el.tagName === 'BUTTON') el.click();
    else buttons()[0]?.focus();
  };
  return {
    close,
    onSelect: select,
    onPlayPause: select,
    onLeft: () => move(-1),
    onRight: () => move(1),
    onUp: () => move(-1),
    onDown: () => move(1),
  };
}

function showNotice(text) {
  document.querySelector('.sports-notice')?.remove();
  const el = document.createElement('div');
  el.className = 'sports-notice';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function todayLabel() {
  return getDateRangeLabel();
}

/** Modal para introducir un evento manual en Eventos::Deportes::tgstorage */
function openAddManualEventModal({ tg, onSaved, onClosed }) {
  const prevFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay sports-manual-overlay';
  overlay.innerHTML = `
    <div class="admin-modal-card sports-manual-card" role="dialog" aria-label="Añadir evento manual">
      <h2 class="sports-config-title">➕ Añadir Evento Manual</h2>
      <p class="sports-config-help">Se guardará en <strong>${esc(EVENTS_STORAGE_CHANNEL_TITLE)}</strong> y estará disponible en todos tus dispositivos.</p>
      <textarea class="sports-manual-textarea" id="sports-manual-text" data-focusable placeholder="Escribe o pega el evento y su enlace. Ejemplo:&#10;21:00 Real Madrid vs Barcelona&#10;https://directo.m3u8" rows="6"></textarea>
      <p class="sports-manual-hint">Formato: incluye la hora (ej: 21:00) y al menos un enlace web o de vídeo.</p>
      <div class="sports-config-actions">
        <button type="button" class="btn-secondary" id="manual-cancel-btn" data-focusable>Cancelar</button>
        <button type="button" class="btn-primary" id="manual-save-btn" data-focusable>Guardar en Eventos</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const textarea = overlay.querySelector('#sports-manual-text');
  const saveBtn = overlay.querySelector('#manual-save-btn');
  const cancelBtn = overlay.querySelector('#manual-cancel-btn');

  const close = () => {
    overlay.remove();
    onClosed?.();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  cancelBtn.onclick = close;

  saveBtn.onclick = async () => {
    const val = (textarea.value || '').trim();
    if (!val) {
      alert('Por favor escribe el evento antes de guardar.');
      textarea.focus();
      return;
    }
    saveBtn.disabled = true;
    saveBtn.textContent = 'Guardando…';
    try {
      await addManualEventToStorage(tg, val);
      overlay.remove();
      showNotice(`✓ Evento guardado en ${EVENTS_STORAGE_CHANNEL_TITLE}`);
      onSaved?.();
    } catch (err) {
      alert('Error guardando evento: ' + (err.message || String(err)));
      saveBtn.disabled = false;
      saveBtn.textContent = 'Guardar en Eventos';
    }
  };

  setTimeout(() => textarea.focus(), 60);
}

/** Muestra la pantalla de Eventos. */
// v0.9.95: manual = el usuario ha pedido rehacer la agenda (↻ o al guardar fuentes). Si no, y ya hay
// archivo de hoy en Eventos::Deportes::tgstorage, solo se lee ese archivo (ver fetchTodayEvents).
export async function showEventsView({ tg, sync, profile, showHome, force = false, manual = false }) {
  const app = document.getElementById('app');
  if (!app) return;
  const goBack = () => showHome(tg, sync, profile, { fast: true, selectedSection: 'deportes' });
  setBackHandler(goBack);
  window.scrollTo(0, 0);

  // La agenda guardada del día se pinta al instante; las fuentes se leen después en segundo plano
  const cached = await loadPersistedEvents().catch(() => null) || getCachedEvents();

  app.innerHTML = `
    <div class="screen sports-events-screen">
      <header class="sports-events-header">
        <button class="btn-icon" data-focusable id="sports-back" title="Volver" aria-label="Volver">←</button>
        <div class="sports-events-heading">
          <h1>Eventos de hoy</h1>
          <span class="sports-events-date">${esc(todayLabel())}</span>
        </div>
        <button class="btn-icon" data-focusable id="sports-add" title="Añadir evento manual" aria-label="Añadir evento manual">➕</button>
        <button class="btn-icon" data-focusable id="sports-reload" title="Actualizar" aria-label="Actualizar">↻</button>
        <button class="btn-icon" data-focusable id="sports-config" title="Fuentes Telegram" aria-label="Fuentes Telegram">📡</button>
        <button class="btn-icon" data-focusable id="sports-config-urls" title="Fuentes URL" aria-label="Fuentes URL">🔗</button>
        <button class="btn-icon" data-focusable id="sports-config-guides" title="Fuentes Guía TV" aria-label="Fuentes Guía TV">📺</button>
      </header>
      <div class="sports-refresh" id="sports-refresh" role="status" aria-live="polite" hidden></div>
      <main class="sports-events-main" id="sports-events-main"></main>
    </div>`;

  const main = app.querySelector('#sports-events-main');
  const status = app.querySelector('#sports-refresh');
  attachEventsListNav(app.querySelector('.sports-events-screen'));
  const rerender = (opts = {}) => showEventsView({ tg, sync, profile, showHome, ...opts });
  const ctx = { tg, sync, profile, showHome, rerender };
  app.querySelector('#sports-back').onclick = goBack;
  app.querySelector('#sports-reload').onclick = () => rerender({ force: true, manual: true });
  app.querySelector('#sports-add').onclick = () => openAddManualEventModal({ tg, onSaved: () => rerender({ force: true }) });
  app.querySelector('#sports-config').onclick = () => openTelegramSourcesModal({ tg, onSaved: () => rerender({ force: true, manual: true }) });
  app.querySelector('#sports-config-urls').onclick = () => openUrlSourcesModal({ onSaved: () => rerender({ force: true, manual: true }) });
  app.querySelector('#sports-config-guides').onclick = () => openGuideSourcesModal({ onSaved: () => rerender({ force: true, manual: true }) });

  const setStatus = (text) => {
    if (!status) return;
    status.textContent = text || '';
    status.hidden = !text;
  };
  let shownSignature = '';
  const show = (data, { silent = false } = {}) => {
    if (!document.body.contains(main)) return;
    const sig = eventsSignature(data);
    if (silent && sig === shownSignature) return; // nada nuevo: no se repinta (no se pierde el foco)
    shownSignature = sig;
    renderList(main, data, { ...ctx, silent });
  };

  if (cached) show(cached);
  if (!force && isEventsCacheFresh(cached)) return;

  if (!cached) {
    main.innerHTML = '<div class="sports-loading"><div class="loader"></div><p id="sports-loading-text">Cargando la agenda de hoy…</p></div>';
  }
  setStatus(cached ? '⟳ Buscando eventos nuevos…' : '');
  try {
    const data = await fetchTodayEvents(tg, {
      force: true,
      manual,
      onPartial: (partial) => {
        // Archivo del día leído: se enseña ya, aunque las fuentes sigan cargando
        if (!shownSignature && partial.events.length) show(partial);
        setStatus('⟳ Buscando eventos nuevos en las fuentes…');
      },
      onProgress: ({ index, total, name }) => {
        const t = document.getElementById('sports-loading-text');
        if (t) t.textContent = `Leyendo ${name} (${index}/${total})…`;
        else if (index > 0) setStatus(`⟳ Buscando eventos nuevos… (${index}/${total})`);
      },
    });
    setStatus('');
    show(data, { silent: shownSignature !== '' });
  } catch (err) {
    if (!document.body.contains(main)) return;
    if (shownSignature) {
      setStatus(`⚠️ No se pudo actualizar: ${err?.message || err}`);
    } else {
      setStatus('');
      main.innerHTML = `<div class="sports-empty"><h2>No se pudieron leer los eventos</h2><p>${esc(err?.message || err)}</p></div>`;
    }
  }
}

// Arriba/abajo por la agenda sin pasar por la navegación espacial general: esta medía la posición de
// TODAS las tarjetas en cada pulsación y encadenaba desplazamientos suaves; con muchos eventos en directo
// el foco iba a tirones en Fire TV / Android TV. Aquí se va a la tarjeta anterior/siguiente directamente.
const LIST_FAST_REPEAT_MS = 260;
function attachEventsListNav(screen) {
  if (!screen) return;
  let lastMoveAt = 0;
  screen.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const cur = document.activeElement;
    if (!cur?.classList?.contains('sports-event-card') || !screen.contains(cur)) return;
    const cards = [...screen.querySelectorAll('.sports-event-card')];
    const i = cards.indexOf(cur);
    const next = e.key === 'ArrowDown' ? cards[i + 1] : cards[i - 1];
    e.preventDefault();
    e.stopPropagation();
    const target = next || (e.key === 'ArrowUp' ? screen.querySelector('#sports-back') : null);
    if (!target) return;
    const now = Date.now();
    const fast = now - lastMoveAt < LIST_FAST_REPEAT_MS || e.repeat;
    lastMoveAt = now;
    target.focus({ preventScroll: true });
    if (target.id === 'sports-back') {
      (screen.querySelector('.sports-events-header') || target).scrollIntoView({ block: 'start', behavior: fast ? 'auto' : 'smooth' });
      return;
    }
    // Primera tarjeta de un grupo: se enseña también su título ("En directo", "Próximos"…)
    const group = target.closest('.sports-group');
    const anchor = group && group.querySelector('.sports-event-card') === target ? group : target;
    const r = anchor.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const margin = Math.round(vh * 0.12);
    if (r.top >= margin && tr.bottom <= vh - margin) return; // ya se ve: no se desplaza
    anchor.scrollIntoView({ block: tr.bottom > vh - margin ? 'end' : 'start', behavior: fast ? 'auto' : 'smooth' });
  }, true);
}

/** Huella de lo que se ve, para no repintar si una actualización no trae nada nuevo. */
function eventsSignature(data) {
  const evs = data?.events || [];
  return `${evs.length}|${evs.map(ev => `${ev.time}~${ev.title}~${ev.competition || ''}~${(ev.links || []).length}`).join('|')}|${(data?.errors || []).length}`;
}

function renderList(main, data, ctx) {
  const now = new Date();
  const events = data?.events || [];
  const errors = data?.errors || [];
  const errorsHtml = errors.length
    ? `<div class="sports-errors">${errors.map(e => `<div>⚠️ <strong>${esc(e.name)}</strong>${e.message ? `: ${esc(e.message)}` : ''}</div>`).join('')}</div>`
    : '';

  if (!events.length) {
    main.innerHTML = `${errorsHtml}
      <div class="sports-empty">
        <div class="sports-empty-icon">🏟️</div>
        <h2>No hay eventos en la agenda</h2>
        <p>No se han encontrado eventos para hoy en <code>${esc(EVENTS_STORAGE_CHANNEL_TITLE)}</code> ni en las fuentes configuradas.</p>
        <div style="display:flex;gap:1rem;justify-content:center;margin-top:1.2rem;flex-wrap:wrap">
          <button type="button" class="btn-primary" data-focusable id="sports-empty-add">➕ Añadir evento manual</button>
          <button type="button" class="btn-secondary" data-focusable id="sports-empty-config">📡 Fuentes Telegram</button>
          <button type="button" class="btn-secondary" data-focusable id="sports-empty-urls">🔗 Fuentes URL</button>
          <button type="button" class="btn-secondary" data-focusable id="sports-empty-guides">📺 Fuentes Guía TV</button>
        </div>
      </div>`;
    main.querySelector('#sports-empty-add').onclick = () => openAddManualEventModal({ tg: ctx.tg, onSaved: () => ctx.rerender({ force: true }) });
    main.querySelector('#sports-empty-config').onclick = () => openTelegramSourcesModal({ tg: ctx.tg, onSaved: () => ctx.rerender({ force: true }) });
    main.querySelector('#sports-empty-urls').onclick = () => openUrlSourcesModal({ onSaved: () => ctx.rerender({ force: true }) });
    main.querySelector('#sports-empty-guides').onclick = () => openGuideSourcesModal({ onSaved: () => ctx.rerender({ force: true }) });
    if (!ctx.silent) setTimeout(() => main.querySelector('#sports-empty-add')?.focus(), 60);
    return;
  }

  const groups = STATUS_GROUPS.map(g => ({ ...g, items: events.filter(ev => eventStatus(ev, now) === g.id) })).filter(g => g.items.length);
  main.innerHTML = errorsHtml + groups.map(g => `
    <section class="sports-group sports-group--${g.id}">
      <h2 class="sports-group-title">${g.label} <span>${g.items.length}</span></h2>
      <div class="sports-event-list">
        ${g.items.map(ev => {
          const viewLinks = sortEventLinks(ev.links);
          const nLinks = viewLinks.length;
          const kinds = [...new Set(viewLinks.map(l => l.label))];
          const idx = events.indexOf(ev);
          const metaSources = ev.sources?.length ? ev.sources.join(' · ') : (ev.isManual ? 'Manual' : 'Eventos');
          return `<button type="button" class="sports-event-card is-${g.id}" data-focusable data-idx="${idx}" data-key="${esc(eventKey(ev))}">
            <span class="sports-event-time">${esc(ev.time || 'Hoy')}</span>
            <span class="sports-event-info">
              <span class="sports-event-title">${esc(ev.title)}</span>
              ${ev.competition ? `<span class="sports-event-comp">${esc(ev.competition)}</span>` : ''}
              <span class="sports-event-meta">${esc(metaSources)} · ${nLinks} ${nLinks === 1 ? 'enlace' : 'enlaces'} · ${esc(kinds.join(', '))}</span>
            </span>
          </button>`;
        }).join('')}
      </div>
    </section>`).join('');

  main.querySelectorAll('.sports-event-card').forEach(card => {
    card.onclick = () => {
      lastFocusedKey = card.dataset.key;
      const ev = events[Number(card.dataset.idx)];
      if (ev) openEvent(ev, ctx);
    };
  });

  // Al repintar por una actualización en segundo plano, el foco solo se mueve si estaba en la lista
  const prevActive = document.activeElement;
  const focusWasInList = !ctx.silent || !prevActive || prevActive === document.body || !document.body.contains(prevActive);
  const prevKey = prevActive?.dataset?.key;
  setTimeout(() => {
    if (!focusWasInList) return;
    const key = prevKey || lastFocusedKey;
    const target = (key && [...main.querySelectorAll('.sports-event-card')].find(c => c.dataset.key === key))
      || main.querySelector('.sports-event-card');
    target?.focus();
    target?.scrollIntoView({ block: 'nearest' });
  }, 60);
}

export function openEvent(ev, ctx, opts = {}) {
  // Directos (m3u8/mp4) → AceStream → webs (sin enlaces de Telegram: no son señales)
  // Nombre de cada servidor cuando la fuente lo trae (API de ZicoTV: "ZicoTV · DAZN LaLiga · HD"…)
  const names = ev.linkNames && typeof ev.linkNames === 'object' ? ev.linkNames : null;
  const links = sortEventLinks(ev.links).map(l => {
    const name = names && (names[l.rawUrl] || names[l.url]);
    return name ? { ...l, label: name } : l;
  });
  if (!links.length) {
    showNotice('Este evento no tiene enlaces para ver');
    return;
  }

  // Si solo hay un enlace disponible:
  if (links.length === 1) {
    launchLink(links[0], ev, ctx, links);
    return;
  }

  // Si hay varios enlaces, mostramos el modal para elegir:
  const prevFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay sports-links-overlay';
  overlay.innerHTML = `
    <div class="admin-modal-card sports-links-card" role="dialog" aria-label="Elegir señal">
      <div class="sports-links-head">
        <div>
          <h2>${esc(ev.title)}</h2>
          <p>${esc(ev.time)}${ev.competition ? ` · ${esc(ev.competition)}` : ''}</p>
        </div>
      </div>
      <div class="sports-links-list">
        ${links.map((lnk, i) => `
          <button type="button" class="sports-link-item ${lnk.playable ? 'is-playable' : ''} ${lnk.kind === 'web' ? 'is-web' : ''}" data-focusable data-idx="${i}">
            <span class="sports-link-icon">${KIND_ICON[lnk.kind] || '🔗'}</span>
            <span class="sports-link-label">${esc(lnk.label)}</span>
            <span class="sports-link-host">${esc(lnk.host)}</span>
          </button>`).join('')}
      </div>
      <div class="sports-links-actions">
        <button type="button" class="btn-secondary" id="sports-links-close" data-focusable>Cerrar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const close = () => {
    overlay.remove();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  // Abierto desde una lista M3U/JSON o un listado web: "Cerrar" vuelve a esa lista (ya no está en pantalla)
  overlay.querySelector('#sports-links-close').onclick = () => {
    close();
    ctx?.reopenList?.();
  };

  overlay.querySelectorAll('.sports-link-item').forEach(btn => {
    btn.onclick = () => {
      const lnk = links[Number(btn.dataset.idx)];
      close();
      if (lnk) launchLink(lnk, ev, ctx, links);
    };
  });

  // Al volver del reproductor se deja el foco en el enlace que se había elegido
  const focusIdx = opts.focusUrl ? links.findIndex(l => (l.rawUrl || l.url) === opts.focusUrl || l.url === opts.focusUrl) : -1;
  setTimeout(() => (overlay.querySelector(`.sports-link-item[data-idx="${Math.max(0, focusIdx)}"]`) || overlay.querySelector('.sports-link-item'))?.focus(), 60);
}

/**
 * Vuelta desde el reproductor (o desde la pantalla de error/búsqueda): si el evento tiene varios
 * enlaces se vuelve a su lista de enlaces, con el foco en el que se había elegido. Antes se volvía
 * a la agenda y había que buscar el evento otra vez.
 */
async function backToLinks(lnk, ev, ctx, links, { rerender = true } = {}) {
  if (rerender) {
    try { await ctx?.rerender?.(); } catch (_) {}
  }
  if ((links || []).length > 1) {
    openEvent({ ...ev, links: links.map(l => l.rawUrl || l.url) }, ctx, { focusUrl: lnk.rawUrl || lnk.url });
  }
}

// Búsqueda del reproductor en curso. Antes solo salía un aviso pequeño durante hasta ~30 s (la web se pide
// directo y luego a varios proxies) y cada nueva pulsación lanzaba otra búsqueda en paralelo: había que
// pulsar varias veces. Ahora hay una sola búsqueda a la vez, con pantalla visible, botón VOLVER y tope de tiempo.
const EXTRACT_TIMEOUT_MS = 7000;
// Comprobación previa del enlace (acortador, tipo de contenido, indicios de reproductor)
const PROBE_TIMEOUT_MS = 5000;
let searching = false;

function showSearchOverlay(title, subtitle, onCancel) {
  const ov = document.createElement('div');
  ov.className = 'player live-player player-sniffing sports-search-overlay';
  ov.style.background = '#000';
  ov.innerHTML = `
    <div class="live-player-osd" id="search-osd">
      <div class="live-player-top">
        <button type="button" class="player-osd-back-btn live-player-back-btn" id="search-back" data-focusable title="Cancelar"><span class="live-player-back-icon">←</span><span class="live-player-back-label">VOLVER</span></button>
        <div class="live-player-titles">
          <div class="live-player-title">${esc(title)}</div>
          ${subtitle ? `<div class="live-player-subtitle">${esc(subtitle)}</div>` : ''}
        </div>
        <span class="live-player-badge is-web">● DETECTANDO REPRODUCTOR</span>
      </div>
      <div class="live-player-status" id="search-status">Buscando el reproductor de la web…</div>
    </div>`;
  document.body.appendChild(ov);
  let done = false;
  const finish = () => {
    if (done) return false;
    done = true;
    unregisterPlayerController();
    ov.remove();
    return true;
  };
  const cancel = () => { if (finish()) onCancel?.(); };
  registerPlayerController(overlayController(ov, cancel));
  const back = ov.querySelector('#search-back');
  if (back) { back.onclick = cancel; try { back.focus(); } catch (_) {} }
  return { remove: finish };
}

// Fallo de reproducción: antes el reproductor se cerraba y quedaba la pantalla en negro sin explicación.
// Ahora se dice por qué y se ofrece otra señal del mismo evento, abrirlo fuera o volver.
function showPlayError({ message, lnk, ev, ctx, links }) {
  const others = (links || []).filter(l => l !== lnk && l.url !== lnk.url);
  const ov = document.createElement('div');
  ov.className = 'player live-player sports-search-overlay sports-play-error';
  ov.style.background = '#000';
  ov.innerHTML = `
    <div class="live-player-osd">
      <div class="live-player-top">
        <button type="button" class="player-osd-back-btn live-player-back-btn" id="perr-back" data-focusable><span class="live-player-back-icon">←</span><span class="live-player-back-label">VOLVER</span></button>
        <div class="live-player-titles">
          <div class="live-player-title">${esc(ev.title)}</div>
          <div class="live-player-subtitle">${esc(lnk.host || '')}</div>
        </div>
      </div>
      <div class="live-player-status" style="display:block;max-width:40rem;margin:18vh auto 0;text-align:center;pointer-events:auto;">
        <p style="margin:0 0 1.2rem;font-size:1.1rem;">${esc(message || 'No se pudo reproducir el enlace')}</p>
        <div style="display:flex;gap:.6rem;flex-wrap:wrap;justify-content:center;">
          ${others.length ? `<button type="button" class="player-osd-action-btn" id="perr-next" data-focusable>▶ Probar otra señal (${others.length})</button>` : ''}
          <button type="button" class="player-osd-action-btn" id="perr-open" data-focusable>↗ Abrir en el navegador</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(ov);
  let done = false;
  const finish = () => {
    if (done) return false;
    done = true;
    unregisterPlayerController();
    ov.remove();
    return true;
  };
  // VOLVER: a la lista de donde salió el canal (lista M3U/JSON, listado web) o a la agenda
  const back = () => { if (finish()) backToLinks(lnk, ev, ctx, links); };
  registerPlayerController(overlayController(ov, back));
  ov.querySelector('#perr-back').onclick = back;
  // Se queda en esta pantalla tras abrir fuera: al volver a la app, VOLVER regresa a la lista
  ov.querySelector('#perr-open').onclick = () => {
    if (openExternal(lnk.rawUrl || lnk.url)) showNotice('Abierto en el navegador. Pulsa VOLVER para regresar a la lista.');
  };
  const nextBtn = ov.querySelector('#perr-next');
  if (nextBtn) {
    nextBtn.onclick = () => {
      if (!finish()) return;
      if (others.length === 1) launchLink(others[0], ev, ctx, others);
      else openEvent({ ...ev, links: others.map(l => l.rawUrl || l.url) }, ctx);
    };
  }
  setTimeout(() => (nextBtn || ov.querySelector('#perr-open'))?.focus(), 60);
}

async function launchLink(lnk, ev, ctx, links = [lnk]) {
  const subtitle = [ev.time, ev.competition].filter(Boolean).join(' · ');
  const title = ev.title;
  const onError = (message) => showPlayError({ message, lnk, ev, ctx, links });
  // Atrás en el reproductor: a la lista de enlaces del evento
  const onClose = () => backToLinks(lnk, ev, ctx, links);

  // 1. Enlace reproducible directamente (HLS, MP4, embed de YouTube o Twitch)
  if (lnk.playable) {
    playLiveUrl({
      url: lnk.url,
      mime: lnk.mime,
      // Cabeceras de las listas M3U/JSON (#EXTVLCOPT, "url|Referer=…", headers del JSON) para ExoPlayer
      headers: ev.headers?.[lnk.rawUrl || lnk.url] || ev.headers?.[lnk.url] || null,
      rawUrl: lnk.rawUrl || lnk.url,
      title,
      subtitle,
      onClose,
      onError,
    });
    return;
  }

  // 2. Enlace externo que no es web (ej. Telegram t.me o AceStream acestream://)
  if (lnk.kind === 'telegram' || lnk.kind === 'acestream') {
    openExternal(lnk.url);
    return;
  }

  // 3. Web de evento (clubes, federaciones, etc.): intentar extraer la señal de vídeo
  if (searching) return; // ya hay una búsqueda en curso: se ignoran las pulsaciones repetidas
  searching = true;
  let cancelled = false;
  const overlay = showSearchOverlay(title, subtitle, () => {
    cancelled = true;
    searching = false;
    // La agenda sigue en pantalla: solo se vuelve a abrir la lista de enlaces
    backToLinks(lnk, ev, ctx, links, { rerender: false });
  });

  // 3a. Comprobación rápida: resuelve acortadores (cutt.ly…) y mira qué hay detrás. Si es un directo
  // HLS o un vídeo, se reproduce ya; si es una web sin ningún indicio de reproductor, se abre la web
  // sin esperar a la extracción ni al detector de señal (antes se perdían ~27 s para nada).
  const setSearchStatus = (txt) => { const el = document.getElementById('search-status'); if (el) el.textContent = txt; };
  setSearchStatus('Comprobando el enlace…');
  let probe = null;
  try { probe = await probeLink(lnk.url, PROBE_TIMEOUT_MS); } catch (_) {}
  if (cancelled) return;
  const pageUrl = probe?.finalUrl && /^https?:\/\//i.test(probe.finalUrl) ? probe.finalUrl : lnk.url;
  if (probe?.kind === 'hls' || probe?.kind === 'video') {
    overlay.remove();
    searching = false;
    showNotice(`Señal directa (${probe.kind.toUpperCase()})`);
    playLiveUrl({
      url: pageUrl,
      mime: probe.kind === 'hls' ? 'application/x-mpegURL' : 'video/mp4',
      rawUrl: lnk.url,
      title,
      subtitle,
      onClose,
      onError,
    });
    return;
  }
  const noPlayerHints = probe?.kind === 'html' && probe.hints && !probe.hints.video && !probe.hints.iframe;

  let extracted = null;
  if (!noPlayerHints) {
    setSearchStatus('Buscando el reproductor de la web…');
    try {
      extracted = await Promise.race([
        extractVideoFromWeb(pageUrl),
        new Promise((resolve) => setTimeout(() => resolve(null), EXTRACT_TIMEOUT_MS)),
      ]);
    } catch (err) {
      console.warn('[eventos] Error extrayendo señal de la web', err);
    }
  }
  if (cancelled) return; // el usuario volvió atrás mientras se buscaba
  overlay.remove();
  searching = false;

  const candidate = Array.isArray(extracted) ? extracted[0] : (extracted?.url ? extracted : null);
  if (candidate?.url) {
    const kindLabel = (candidate.kind || 'directo').toUpperCase();
    showNotice(`Señal encontrada (${kindLabel})`);
    playLiveUrl({
      url: candidate.url,
      mime: candidate.mime || (candidate.kind === 'hls' ? 'application/x-mpegURL' : (candidate.kind === 'iframe' ? 'iframe' : 'text/html')),
      rawUrl: lnk.url,
      // La web original del evento: "Web original" y "Limpieza fuerte" la usan en lugar del embed extraído
      pageUrl: (candidate.kind === 'iframe' || candidate.mime === 'iframe') ? pageUrl : '',
      title,
      subtitle,
      isWebPage: candidate.kind === 'iframe' || candidate.mime === 'iframe',
      onClose,
      onError,
    });
    return;
  }

  // Fallback: abrir en reproductor web integrado con visor y controles (ya con la web final del acortador;
  // sin indicios de reproductor no se espera al detector de señal)
  playLiveUrl({
    url: pageUrl,
    mime: 'text/html',
    skipSniff: noPlayerHints,
    title,
    subtitle,
    isWebPage: true,
    onClose,
    onError,
  });
}
