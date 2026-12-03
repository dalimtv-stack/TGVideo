// src/sports/customLinks.js
// URLs personalizadas de Eventos (Deportes): utilidades compartidas por todas las skins.
// Se guardan junto a las fuentes de Telegram (eventsSources.js) y se sincronizan entre dispositivos.
// Al pulsar una tarjeta se abre con el mismo lanzador que los enlaces de la agenda: stream directo,
// extracción de vídeo de la web o, si no se encuentra, la web dentro del reproductor integrado.
import { openEvent } from './eventsView.js';

export function linkHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || url; } catch (_) { return String(url || ''); }
}

/** Abre una URL personalizada como si fuese un evento con un único enlace. */
export function openCustomLink(link, ctx = {}) {
  if (!link?.url) return;
  openEvent({
    title: link.title || linkHost(link.url),
    time: '',
    competition: linkHost(link.url),
    links: [link.url],
    isManual: true,
  }, ctx);
}
