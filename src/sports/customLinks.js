// src/sports/customLinks.js
// URLs personalizadas de Eventos (Deportes): utilidades compartidas por todas las skins.
// Se guardan junto a las fuentes de Telegram (eventsSources.js) y se sincronizan entre dispositivos.
// Al pulsar una tarjeta:
//  - Si la URL es una portada con varios partidos (p. ej. una web de directos), se leen los partidos
//    y se muestran como lista propia de TGVideo (webListing.js), navegable con el mando.
//  - Si no, se abre con el mismo lanzador que los enlaces de la agenda: stream directo,
//    extracción de vídeo de la web o, si no se encuentra, la web dentro del reproductor integrado.
import { openEvent } from './eventsView.js';
import { tryOpenListing } from './webListing.js';

export function linkHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || url; } catch (_) { return String(url || ''); }
}

let opening = false;

function openAsSingleEvent(link, ctx) {
  openEvent({
    title: link.title || linkHost(link.url),
    time: '',
    competition: linkHost(link.url),
    links: [link.url],
    isManual: true,
  }, ctx);
}

/** Abre una URL personalizada: lista de partidos si es una portada; si no, como evento con un único enlace. */
export async function openCustomLink(link, ctx = {}) {
  if (!link?.url || opening) return;
  opening = true;
  const host = linkHost(link.url);
  try {
    const handled = await tryOpenListing({
      url: link.url,
      title: link.title || host,
      host,
      onPick: (m) => openEvent({
        title: m.title,
        time: m.time || '',
        competition: m.competition || host,
        links: [m.url],
        isManual: true,
      }, ctx),
      onOpenWeb: () => openAsSingleEvent(link, ctx),
    });
    if (!handled) openAsSingleEvent(link, ctx);
  } catch (err) {
    console.warn('[customLinks] Error abriendo la URL:', err?.message || err);
    openAsSingleEvent(link, ctx);
  } finally {
    opening = false;
  }
}
