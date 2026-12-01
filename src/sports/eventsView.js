// src/sports/eventsView.js
// Pantalla "Eventos": agenda deportiva del día leída de las fuentes configuradas.
// Permite reproducir streams directos (.m3u8, MP4), extraer señales de vídeo
// de webs enlazadas (clubes de categorías inferiores) o abrir enlaces externos.
import { setBackHandler } from '../ui/dpad.js';
import { classifyLink, eventStatus } from './eventsParser.js';
import { fetchTodayEvents, getCachedEvents, loadEventSources } from './eventsSources.js';
import { openEventsConfigModal } from './eventsConfigModal.js';
import { playLiveUrl } from './livePlayer.js';
import { extractVideoFromWeb } from './webExtractor.js';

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
  web: '🌐',
};

const STATUS_GROUPS = [
  { id: 'live', label: '🔴 En directo' },
  { id: 'upcoming', label: '🕒 Próximos' },
  { id: 'finished', label: '✔ Finalizados' },
];

let lastFocusedKey = null;

function eventKey(ev) {
  return `${ev.time}|${ev.title}`;
}

function openExternal(url) {
  const native = Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
  window.open(url, native ? '_system' : '_blank');
}

function showNotice(text) {
  document.querySelector('.sports-notice')?.remove();
  const el = document.createElement('div');
  el.className = 'sports-notice';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function todayLabel() {
  return new Date().toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
}

/** Muestra la pantalla de Eventos. */
export async function showEventsView({ tg, sync, profile, showHome, force = false }) {
  const app = document.getElementById('app');
  if (!app) return;
  const goBack = () => showHome(tg, sync, profile, { fast: true, selectedSection: 'deportes' });
  setBackHandler(goBack);
  window.scrollTo(0, 0);

  const sources = await loadEventSources();
  const cached = getCachedEvents();

  app.innerHTML = `
    <div class="screen sports-events-screen">
      <header class="sports-events-header">
        <button class="btn-icon" data-focusable id="sports-back" title="Volver" aria-label="Volver">←</button>
        <div class="sports-events-heading">
          <h1>Eventos de hoy</h1>
          <span class="sports-events-date">${esc(todayLabel())}</span>
        </div>
        <button class="btn-icon" data-focusable id="sports-reload" title="Actualizar" aria-label="Actualizar">↻</button>
        <button class="btn-icon" data-focusable id="sports-config" title="Configurar Eventos" aria-label="Configurar Eventos">⚙</button>
      </header>
      <main class="sports-events-main" id="sports-events-main"></main>
    </div>`;

  const main = app.querySelector('#sports-events-main');
  const rerender = (opts = {}) => showEventsView({ tg, sync, profile, showHome, ...opts });
  app.querySelector('#sports-back').onclick = goBack;
  app.querySelector('#sports-reload').onclick = () => rerender({ force: true });
  app.querySelector('#sports-config').onclick = () => openEventsConfigModal({ tg, onSaved: () => rerender({ force: true }) });

  if (!sources.length) {
    main.innerHTML = `
      <div class="sports-empty">
        <div class="sports-empty-icon">🏟️</div>
        <h2>Sin fuentes de eventos</h2>
        <p>Configura los canales, grupos o temas de Telegram donde se publica la agenda de eventos públicos del día.</p>
        <button type="button" class="btn-primary" data-focusable id="sports-empty-config">⚙️ Configurar Eventos</button>
      </div>`;
    main.querySelector('#sports-empty-config').onclick = () => openEventsConfigModal({ tg, onSaved: () => rerender({ force: true }) });
    setTimeout(() => main.querySelector('#sports-empty-config')?.focus(), 60);
    return;
  }

  let data = cached;
  if (force || !cached) {
    main.innerHTML = '<div class="sports-loading"><div class="loader"></div><p id="sports-loading-text">Leyendo mensajes de hoy…</p></div>';
    try {
      data = await fetchTodayEvents(tg, {
        force,
        onProgress: ({ index, total, name }) => {
          const t = document.getElementById('sports-loading-text');
          if (t) t.textContent = `Leyendo ${name} (${index}/${total})…`;
        },
      });
    } catch (err) {
      main.innerHTML = `<div class="sports-empty"><h2>No se pudieron leer los eventos</h2><p>${esc(err?.message || err)}</p></div>`;
      return;
    }
    if (!document.body.contains(main)) return;
  }

  renderList(main, data, { tg, sync, profile, showHome, rerender });
}

function renderList(main, data, ctx) {
  const now = new Date();
  const events = data?.events || [];
  const errors = data?.errors || [];
  const errorsHtml = errors.length
    ? `<div class="sports-errors">⚠️ No se pudieron leer: ${errors.map(e => esc(e.name)).join(', ')}</div>`
    : '';

  if (!events.length) {
    main.innerHTML = `${errorsHtml}
      <div class="sports-empty">
        <div class="sports-empty-icon">📭</div>
        <h2>No hay eventos hoy</h2>
        <p>No se han encontrado mensajes de hoy con hora y enlace en las fuentes configuradas.</p>
      </div>`;
    setTimeout(() => document.getElementById('sports-reload')?.focus(), 60);
    return;
  }

  const groups = STATUS_GROUPS.map(g => ({ ...g, items: events.filter(ev => eventStatus(ev, now) === g.id) })).filter(g => g.items.length);
  main.innerHTML = errorsHtml + groups.map(g => `
    <section class="sports-group sports-group--${g.id}">
      <h2 class="sports-group-title">${g.label} <span>${g.items.length}</span></h2>
      <div class="sports-event-list">
        ${g.items.map(ev => {
          const kinds = [...new Set(ev.links.map(u => classifyLink(u).label))];
          const idx = events.indexOf(ev);
          return `<button type="button" class="sports-event-card is-${g.id}" data-focusable data-idx="${idx}" data-key="${esc(eventKey(ev))}">
            <span class="sports-event-time">${esc(ev.time)}</span>
            <span class="sports-event-info">
              <span class="sports-event-title">${esc(ev.title)}</span>
              ${ev.competition ? `<span class="sports-event-comp">${esc(ev.competition)}</span>` : ''}
              <span class="sports-event-meta">${esc(ev.sources.join(' · '))} · ${ev.links.length} ${ev.links.length === 1 ? 'enlace' : 'enlaces'} · ${esc(kinds.join(', '))}</span>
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

  setTimeout(() => {
    const target = (lastFocusedKey && [...main.querySelectorAll('.sports-event-card')].find(c => c.dataset.key === lastFocusedKey))
      || main.querySelector('.sports-event-card');
    target?.focus();
    target?.scrollIntoView({ block: 'nearest' });
  }, 60);
}

function openEvent(ev, ctx) {
  const links = ev.links.map(classifyLink);
  links.sort((a, b) => Number(b.playable) - Number(a.playable));

  // Si solo hay un enlace disponible:
  if (links.length === 1) {
    runLink(ev, links[0], ctx, []);
    return;
  }
  openLinkPicker(ev, links, ctx);
}

/** Ejecuta un enlace: reproduce streams directos o extrae señales de vídeo de páginas web. */
async function runLink(ev, link, ctx, queue) {
  // Si no es reproducible directamente y es un enlace web, intentar extraer vídeo
  if (!link.playable) {
    if (link.kind === 'web') {
      showNotice('Buscando señal de vídeo en la web del evento…');
      try {
        const streams = await extractVideoFromWeb(link.url);
        if (streams && streams.length > 0) {
          const [first, ...rest] = streams;
          showNotice(`Vídeo detectado: ${first.label}. Conectando…`);
          runLink(ev, first, ctx, [...rest, ...queue]);
          return;
        }
      } catch (err) {
        console.warn('[eventos] Error extrayendo señal de la web', err);
      }
      showNotice('No se detectó reproductor directo en la web. Abriendo en navegador…');
    }
    openExternal(link.rawUrl || link.url);
    return;
  }

  playLiveUrl({
    url: link.url,
    mime: link.mime || '',
    title: ev.title,
    subtitle: [ev.time, ev.competition].filter(Boolean).join(' · '),
    mount: document.getElementById('app'),
    onClose: () => ctx.rerender(),
    onError: (message) => {
      if (queue.length) {
        showNotice(`Enlace sin señal (${message}). Probando el siguiente…`);
        const [next, ...rest] = queue;
        runLink(ev, next, ctx, rest);
        return;
      }
      ctx.rerender();
      setTimeout(() => showNotice(`No se pudo reproducir: ${message}`), 100);
    },
  });
}

function openLinkPicker(ev, initialLinks, ctx) {
  let currentLinks = [...initialLinks];
  const prevFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay sports-links-overlay';

  const renderModalContent = () => {
    const playable = currentLinks.filter(l => l.playable);
    const hasWebs = currentLinks.some(l => l.kind === 'web');

    overlay.innerHTML = `
      <div class="admin-modal-card sports-links-card" role="dialog" aria-label="Enlaces del evento">
        <div class="sports-links-head">
          <span class="sports-event-time">${esc(ev.time)}</span>
          <div>
            <h2>${esc(ev.title)}</h2>
            ${ev.competition ? `<p>${esc(ev.competition)}</p>` : ''}
          </div>
        </div>
        <div class="sports-links-list">
          ${playable.length > 1 ? `
            <button type="button" class="sports-link-item is-auto" data-focusable data-auto="1">
              <span>▶</span><span>Reproducir (prueba los ${playable.length} enlaces directos en orden)</span>
            </button>
          ` : ''}

          ${hasWebs ? `
            <button type="button" class="sports-link-item is-web-scan" data-focusable data-scan-webs="1" style="background: rgba(56,189,248,0.15); border-color: rgba(56,189,248,0.45); color: #7dd3fc; font-weight: 600;">
              <span>🔍</span><span>Extraer señales de vídeo de las webs del evento</span>
            </button>
          ` : ''}

          ${currentLinks.map((l, i) => `
            <button type="button" class="sports-link-item ${l.playable ? 'is-playable' : (l.kind === 'web' ? 'is-web' : '')}" data-focusable data-i="${i}">
              <span class="sports-link-icon">${KIND_ICON[l.kind] || '↗'}</span>
              <span class="sports-link-label">${l.playable ? 'Reproducir' : (l.kind === 'web' ? 'Buscar vídeo en' : 'Abrir')} · ${esc(l.label)}</span>
              <span class="sports-link-host">${esc(l.host)}</span>
            </button>
          `).join('')}
        </div>
        <div class="sports-links-actions">
          <button type="button" class="btn-secondary" id="modal-cancel-btn" data-focusable>Cerrar</button>
        </div>
      </div>`;

    overlay.querySelector('#modal-cancel-btn').onclick = () => {
      overlay.remove();
      try { prevFocus?.focus?.(); } catch (_) {}
    };

    // Botón de escaneo de webs del evento
    const scanBtn = overlay.querySelector('[data-scan-webs]');
    if (scanBtn) {
      scanBtn.onclick = async () => {
        scanBtn.disabled = true;
        scanBtn.textContent = 'Buscando señales de vídeo en las webs…';
        const webLinks = currentLinks.filter(l => l.kind === 'web');
        const found = [];
        for (const w of webLinks) {
          try {
            const streams = await extractVideoFromWeb(w.url);
            if (streams.length) found.push(...streams);
          } catch (_) {}
        }
        if (found.length) {
          showNotice(`¡Se han encontrado ${found.length} señal(es) de vídeo en las webs!`);
          currentLinks = [...found, ...currentLinks];
          renderModalContent();
        } else {
          showNotice('No se detectaron reproductores directos en las webs.');
          scanBtn.textContent = 'No se detectaron vídeos extraíbles';
          setTimeout(() => renderModalContent(), 1500);
        }
      };
    }

    // Botones de reproducción o extracción individual
    overlay.querySelectorAll('.sports-link-item').forEach(btn => {
      if (btn.hasAttribute('data-scan-webs')) return;

      btn.onclick = async () => {
        if (btn.dataset.auto) {
          overlay.remove();
          const [first, ...rest] = playable;
          runLink(ev, first, ctx, rest);
          return;
        }

        const link = currentLinks[Number(btn.dataset.i)];
        if (!link) return;

        if (link.kind === 'web' && !link.playable) {
          btn.disabled = true;
          const origText = btn.innerHTML;
          btn.innerHTML = '<span>⏳</span><span>Extrayendo vídeo de la web…</span>';
          try {
            const streams = await extractVideoFromWeb(link.url);
            if (streams && streams.length > 0) {
              overlay.remove();
              const [first, ...rest] = streams;
              showNotice(`Vídeo detectado: ${first.label}. Conectando…`);
              runLink(ev, first, ctx, rest);
              return;
            }
          } catch (_) {}
          btn.innerHTML = origText;
          btn.disabled = false;
        }

        overlay.remove();
        if (!link.playable) prevFocus?.focus?.();
        runLink(ev, link, ctx, []);
      };
    });

    setTimeout(() => overlay.querySelector('.sports-link-item')?.focus(), 60);
  };

  document.body.appendChild(overlay);
  renderModalContent();
}
