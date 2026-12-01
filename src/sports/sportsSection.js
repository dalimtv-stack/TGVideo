// src/sports/sportsSection.js
// Inserta la sección "Eventos" (con su botón de configuración) al principio de la pestaña Deportes.
import { showEventsView } from './eventsView.js';
import { openEventsConfigModal } from './eventsConfigModal.js';
import { loadEventSources, EVENTS_STORAGE_CHANNEL_TITLE } from './eventsSources.js';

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
      <button type="button" class="sports-config-btn" data-focusable id="sports-open-config" title="Configurar Fuentes de Eventos">⚙️ Fuentes</button>
    </div>
    ${hasItems ? '' : '<p class="sports-section-hint">Aún no tienes vídeos de deportes en tus canales.</p>'}`;
  main.prepend(section);

  section.querySelector('#sports-open-events').onclick = () => showEventsView({ tg, sync, profile, showHome });
  section.querySelector('#sports-open-config').onclick = () => openEventsConfigModal({
    tg,
    onSaved: () => showEventsView({ tg, sync, profile, showHome, force: true }),
  });

  const sources = await loadEventSources().catch(() => []);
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
