// src/sports/customLinks.js
// URLs personalizadas de Eventos (Deportes): utilidades compartidas por todas las skins.
// Se guardan junto a las fuentes de Telegram (eventsSources.js) y se sincronizan entre dispositivos.
// Al pulsar una tarjeta:
//  - Si la URL es de ZicoTV, se piden los partidos a su API pública (zicoListing.js) y cada partido se
//    abre con todos sus servidores, con su nombre.
//  - Si la URL es una lista JSON o M3U (canales/eventos), se descarga y se muestra como lista propia
//    (playlistImport.js); cada entrada se abre con sus señales y cabeceras.
//  - Si la URL es una portada con varios partidos (p. ej. una web de directos), se leen los partidos
//    y se muestran como lista propia de TGVideo (webListing.js), navegable con el mando.
//  - Si no, se abre con el mismo lanzador que los enlaces de la agenda: stream directo,
//    extracción de vídeo de la web o, si no se encuentra, la web dentro del reproductor integrado.
import { openEvent } from './eventsView.js';
import { tryOpenListing } from './webListing.js';
import { tryOpenPlaylist, playlistIcon } from './playlistImport.js';
import { addListingToAgenda } from './listingAgenda.js';
import { isZicoUrl } from './zicoApi.js';
import { tryOpenZicoListing } from './zicoListing.js';

export function linkHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || url; } catch (_) { return String(url || ''); }
}

/** Icono de la tarjeta: 📋 para listas JSON/M3U, 🔗 para el resto. */
export function linkIcon(url) {
  return playlistIcon(url) || '🔗';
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
  // Lista abierta (M3U/JSON o listado web) y la entrada elegida: al cerrar el reproductor, pulsar VOLVER
  // en el aviso de error o "Cerrar" en el selector de señales se vuelve a ESTA lista, no a Deportes.
  const view = { kind: '', closed: false };
  let reopening = false;
  const reopenList = async () => {
    if (reopening || view.closed || !view.kind) return;
    reopening = true;
    try {
      if (view.kind === 'playlist') await tryOpenPlaylist({ url: view.url || link.url, title: link.title || host, host, onPick: openPicked, view });
      else if (view.kind === 'zico') await tryOpenZicoListing({ url: link.url, title: link.title || host, host, onPick: openZicoMatch, onOpenWeb: () => openAsSingleEvent(link, ctx), onAddToAgenda: addToAgenda, view });
      else if (view.kind === 'listing') await tryOpenListing({ url: link.url, title: link.title || host, host, onPick: openMatch, onOpenWeb: () => openAsSingleEvent(link, ctx), onAddToAgenda: addToAgenda, view });
    } catch (err) {
      console.warn('[customLinks] No se pudo reabrir la lista:', err?.message || err);
    } finally {
      reopening = false;
    }
  };
  const listCtx = {
    ...ctx,
    // La pantalla de debajo se vacía al abrir el reproductor: se repinta y encima se reabre la lista
    rerender: async (...args) => {
      try { await ctx.rerender?.(...args); } catch (_) {}
      await reopenList();
    },
    reopenList,
  };
  const openMatch = (m) => openEvent({
    title: m.title,
    time: m.time || '',
    competition: m.competition || host,
    links: [m.url],
    isManual: true,
  }, listCtx);
  // Partido de ZicoTV: todos sus servidores, con el nombre que trae la API
  const openZicoMatch = (m, { links, linkNames } = {}) => openEvent({
    title: m.title,
    time: m.time || '',
    competition: m.competition || host,
    links: links?.length ? links : [m.url],
    linkNames,
    isManual: true,
  }, listCtx);
  // "➕ Añadir a la agenda" en el listado de partidos (solo con Telegram conectado: se guarda en el canal central)
  const addToAgenda = ctx.tg
    ? (matches, opts = {}) => addListingToAgenda(ctx.tg, { matches, title: link.title || host, host, ...opts })
    : null;
  const openPicked = (ev) => openEvent({
    title: ev.title,
    time: ev.time || '',
    competition: ev.competition || host,
    links: ev.links,
    headers: ev.headers || {},
    isManual: true,
  }, listCtx);
  try {
    // 0. ZicoTV: su API (la web no se puede leer como listado)
    if (isZicoUrl(link.url)) {
      view.kind = 'zico';
      if (await tryOpenZicoListing({ url: link.url, title: link.title || host, host, onPick: openZicoMatch, onOpenWeb: () => openAsSingleEvent(link, ctx), onAddToAgenda: addToAgenda, view })) return;
      view.kind = '';
      openAsSingleEvent(link, ctx);
      return;
    }
    // 1. Lista JSON / M3U
    view.kind = 'playlist';
    if (await tryOpenPlaylist({ url: link.url, title: link.title || host, host, onPick: openPicked, view })) return;
    // 2. Portada web con varios partidos
    view.kind = 'listing';
    const handled = await tryOpenListing({
      url: link.url,
      title: link.title || host,
      host,
      onPick: openMatch,
      onOpenWeb: () => openAsSingleEvent(link, ctx),
      onAddToAgenda: addToAgenda,
      view,
    });
    if (!handled) view.kind = '';
    if (!handled) openAsSingleEvent(link, ctx);
  } catch (err) {
    console.warn('[customLinks] Error abriendo la URL:', err?.message || err);
    openAsSingleEvent(link, ctx);
  } finally {
    opening = false;
  }
}
