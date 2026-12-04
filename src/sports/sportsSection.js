// src/sports/sportsSection.js
// Inserta la sección "Eventos" (con su botón de configuración) al principio de la pestaña Deportes.
import { showEventsView } from './eventsView.js';
import { openTelegramSourcesModal } from './eventsConfigModal.js';
import { openUrlSourcesModal } from './urlSourcesModal.js';
import { openGuideSourcesModal } from './guideSourcesModal.js';
import { loadEventSources, loadEventLinks, clearEventsStorageChannel, EVENTS_STORAGE_CHANNEL_TITLE } from './eventsSources.js';
import { openCustomLink, linkHost, linkIcon } from './customLinks.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Fila de tarjetas con las URLs personalizadas (debajo de la fila de Eventos). */
function paintLinksRow(section, links, ctx) {
  section.querySelector('.sports-links-row')?.remove();
  if (!links.length) return;
  const row = document.createElement('div');
  row.className = 'sports-links-row';
  row.setAttribute('aria-label', 'URLs personalizadas');
  row.innerHTML = links.map((l, i) => `
    <button type="button" class="sports-custom-link-card" data-focusable data-link-idx="${i}" title="${esc(l.url)}">
      <span class="sports-custom-link-icon" aria-hidden="true">${linkIcon(l.url)}</span>
      <span class="sports-custom-link-text">
        <span class="sports-custom-link-title">${esc(l.title)}</span>
        <span class="sports-custom-link-host">${esc(linkHost(l.url))}</span>
      </span>
    </button>`).join('');
  const hint = section.querySelector('.sports-section-hint');
  if (hint) section.insertBefore(row, hint); else section.appendChild(row);
  row.querySelectorAll('.sports-custom-link-card').forEach(card => {
    card.onclick = () => openCustomLink(links[Number(card.dataset.linkIdx)], ctx);
  });
}

export async function mountSportsSection({ tg, sync, profile, showHome, hasItems = true }) {
  const main = document.querySelector('.home-main');
  if (!main || main.querySelector('.sports-section')) return;
  const section = document.createElement('section');
  section.className = 'sports-section';
  section.innerHTML = `
    <div class="sports-section-row">
      <button type="button" class="sports-events-banner" data-focusable id="sports-open-events">
        <span class="sports-events-banner-icon">🏟️</span>
        <span class="sports-events-banner-text">
          <span class="sports-events-banner-title">Eventos</span>
          <span class="sports-events-banner-sub" id="sports-events-sub">Agenda centralizada en ${EVENTS_STORAGE_CHANNEL_TITLE}</span>
        </span>
        <span class="sports-events-banner-go">➔</span>
      </button>
      <button type="button" class="sports-config-btn" data-focusable id="sports-open-config" title="Canales, grupos y temas de Telegram de donde se leen los eventos">📡 Fuentes Telegram</button>
      <button type="button" class="sports-config-btn" data-focusable id="sports-open-urls" title="Webs, directos y listas JSON/M3U que salen como tarjetas">🔗 Fuentes URL</button>
      <button type="button" class="sports-config-btn" data-focusable id="sports-open-guides" title="Webs de programación deportiva de donde se leen los nombres y horas de los eventos">📺 Fuentes Guía TV</button>
      <button type="button" class="sports-config-btn sports-clear-btn" data-focusable id="sports-clear-storage" title="Borrar todos los mensajes de ${EVENTS_STORAGE_CHANNEL_TITLE}">🗑️ Borrar mensajes canal eventos</button>
    </div>
    ${hasItems ? '' : '<p class="sports-section-hint">Aún no tienes vídeos de deportes en tus canales.</p>'}`;
  main.prepend(section);

  section.querySelector('#sports-open-events').onclick = () => showEventsView({ tg, sync, profile, showHome });
  const linkCtx = {
    tg, sync, profile, showHome,
    rerender: () => showHome(tg, sync, profile, { fast: true, selectedSection: 'deportes' }),
  };
  section.querySelector('#sports-open-config').onclick = () => openTelegramSourcesModal({
    tg,
    onSaved: () => showEventsView({ tg, sync, profile, showHome, force: true }),
  });
  // URLs: se repintan las tarjetas aquí mismo (añadidas, editadas, quitadas o reordenadas)
  section.querySelector('#sports-open-urls').onclick = () => openUrlSourcesModal({
    onSaved: async (links) => paintLinksRow(section, links || await loadEventLinks().catch(() => []), linkCtx),
  });

  section.querySelector('#sports-open-guides').onclick = () => openGuideSourcesModal({
    onSaved: () => showEventsView({ tg, sync, profile, showHome, force: true }),
  });

  const clearBtn = section.querySelector('#sports-clear-storage');
  clearBtn.onclick = async () => {
    if (clearBtn.disabled) return;
    const ok = window.confirm(
      `¿Borrar TODOS los mensajes de ${EVENTS_STORAGE_CHANNEL_TITLE}?\n\n` +
      'Se eliminan los archivos de agenda, las copias antiguas de las fuentes y también los eventos añadidos a mano. No se puede deshacer.\n' +
      'En la próxima sincronización se volverá a crear el archivo de agenda de hoy con tus fuentes.'
    );
    if (!ok) return;
    const label = clearBtn.textContent;
    clearBtn.disabled = true;
    clearBtn.textContent = '🗑️ Buscando mensajes…';
    try {
      const res = await clearEventsStorageChannel(tg, {
        onProgress: ({ phase, deleted, total, wait }) => {
          if (phase === 'scan') clearBtn.textContent = total ? `🗑️ Leyendo… (${total})` : '🗑️ Buscando mensajes…';
          else if (phase === 'flood') clearBtn.textContent = `⏳ Límite de Telegram: esperando ${wait}s (${deleted}/${total})`;
          else clearBtn.textContent = `🗑️ Borrando ${deleted}/${total}…`;
        },
      });
      window.alert(res.total
        ? `✓ Se han borrado ${res.deleted} mensaje(s) de ${EVENTS_STORAGE_CHANNEL_TITLE}.`
        : `${EVENTS_STORAGE_CHANNEL_TITLE} ya estaba vacío.`);
    } catch (err) {
      window.alert('No se pudieron borrar los mensajes: ' + (err?.errorMessage || err?.message || String(err)));
    } finally {
      clearBtn.disabled = false;
      clearBtn.textContent = label;
    }
  };

  const sources = await loadEventSources().catch(() => []);
  if (!section.isConnected) return;
  paintLinksRow(section, await loadEventLinks().catch(() => []), linkCtx);
  const sub = section.querySelector('#sports-events-sub');
  if (sub) {
    sub.textContent = sources.length
      ? `Agenda de hoy · Sincronizada con ${sources.length} ${sources.length === 1 ? 'fuente' : 'fuentes'}`
      : `Agenda central en ${EVENTS_STORAGE_CHANNEL_TITLE}`;
  }

  const active = document.activeElement;
  if (!hasItems || !active || active === document.body) {
    setTimeout(() => section.querySelector('#sports-open-events')?.focus(), 120);
  }
}
