// src/skins/androidtv/tvSports.js
// Deportes en la skin Android TV: fila de eventos en directo (tarjetas apaisadas con hora, equipos
// y punto rojo; al pulsar se reproduce directamente) y fila de vídeos nuevos de deportes.
// Reutiliza la agenda de "Eventos::Deportes::tgstorage" y el lanzador de eventos de sports/.
import { getCachedEvents, fetchTodayEvents } from '../../sports/eventsSources.js';
import { eventStatus } from '../../sports/eventsParser.js';
import { openEvent, showEventsView } from '../../sports/eventsView.js';
import { markSectionSeen, uploadMs } from './tvSkinPrefs.js';
import { esc, wavesHtml, tvCardHtml, hydrateCards, bindCards } from './tvShared.js';
import { attachTvNav, focusTv } from './tvNav.js';

function liveFrom(data) {
  const now = new Date();
  return (data?.events || []).filter(ev => eventStatus(ev, now) === 'live');
}

function eventCardsHtml(live, loading) {
  const cards = live.map((ev, i) => `
    <button type="button" class="tv-event-card" data-focusable data-live-idx="${i}" data-tv-key="ev-${esc(ev.time || 'hoy')}-${esc(ev.title)}">
      <span class="tv-event-top"><span class="tv-event-time">${esc(ev.time || 'Hoy')}</span><span class="tv-live"><i></i>EN DIRECTO</span></span>
      <span class="tv-event-title">${esc(ev.title)}</span>
      ${ev.competition ? `<span class="tv-event-comp">${esc(ev.competition)}</span>` : ''}
    </button>`).join('');
  const empty = !live.length
    ? `<div class="tv-event-empty">${loading ? 'Buscando eventos en directo…' : 'No hay eventos en directo ahora mismo'}</div>`
    : '';
  const agenda = `
    <button type="button" class="tv-event-card tv-event-card--agenda" data-focusable data-tv-key="agenda">
      <span class="tv-event-title">Agenda completa</span>
      <span class="tv-event-comp">Próximos, finalizados y fuentes ›</span>
    </button>`;
  return empty + cards + agenda;
}

export function renderTvSports(app, ctx, sportTitles = []) {
  const { profile, tg, sync, showHome } = ctx;
  const videos = [...sportTitles].sort((a, b) => uploadMs(b) - uploadMs(a));
  let live = liveFrom(getCachedEvents());

  app.innerHTML = `
    <div class="screen home-screen tv-skin tv-category tv-sports" data-tv-screen="deportes">
      ${wavesHtml()}
      <header class="tv-cat-header">
        <button type="button" class="tv-back" data-focusable data-tv-key="back" aria-label="Volver">‹</button>
        <div class="tv-cat-title">Deportes</div>
      </header>
      <section class="tv-row" data-row-id="live">
        <h2 class="tv-row-title">En directo</h2>
        <div class="tv-row-track tv-events-track"></div>
      </section>
      <section class="tv-row" data-row-id="sport-videos">
        <h2 class="tv-row-title">Vídeos nuevos</h2>
        ${videos.length
          ? `<div class="tv-row-track">${videos.map(t => tvCardHtml(t, { rowId: 'sport-videos', wide: true })).join('')}</div>`
          : '<div class="tv-event-empty">Aún no tienes vídeos de deportes en tus canales.</div>'}
      </section>
    </div>`;

  const root = app.querySelector('.tv-skin');
  const track = root.querySelector('.tv-events-track');
  attachTvNav(root);
  hydrateCards(root);
  bindCards(root, videos, (t) => ctx.libraryViews.showDetail(tg, sync, profile, t));
  const goHome = () => showHome(tg, sync, profile, { fast: true, selectedSection: 'inicio' });
  root.querySelector('.tv-back').onclick = goHome;

  const eventCtx = {
    tg, sync, profile, showHome,
    rerender: () => showHome(tg, sync, profile, { fast: true, selectedSection: 'deportes' }),
  };

  const paintEvents = (loading) => {
    const focusedKey = track.contains(document.activeElement) ? document.activeElement.dataset.tvKey : null;
    track.innerHTML = eventCardsHtml(live, loading);
    track.querySelectorAll('.tv-event-card[data-live-idx]').forEach(card => {
      card.onclick = () => {
        const ev = live[Number(card.dataset.liveIdx)];
        if (ev) openEvent(ev, eventCtx);
      };
    });
    track.querySelector('.tv-event-card--agenda').onclick = () => showEventsView({ tg, sync, profile, showHome });
    if (focusedKey) {
      const again = [...track.querySelectorAll('[data-tv-key]')].find(el => el.dataset.tvKey === focusedKey);
      focusTv(again || track.querySelector('.tv-event-card'), { smooth: false });
    }
  };

  paintEvents(!getCachedEvents());
  setTimeout(() => focusTv(track.querySelector('.tv-event-card[data-live-idx]') || root.querySelector('.tv-card') || track.querySelector('.tv-event-card'), { smooth: false }), 60);

  // Actualiza la agenda sin bloquear la pantalla
  if (tg) {
    fetchTodayEvents(tg, { force: false }).then(data => {
      if (!root.isConnected) return;
      live = liveFrom(data);
      markSectionSeen(profile.id, 'deportes', live);
      paintEvents(false);
    }).catch(err => {
      console.warn('[tvSports] No se pudieron leer los eventos:', err);
      if (root.isConnected) paintEvents(false);
    });
  }
}
