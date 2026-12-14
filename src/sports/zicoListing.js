// src/sports/zicoListing.js
// URL personalizada de ZicoTV (p. ej. https://zicotvhd.xyz/calendar): su web monta los partidos con
// JavaScript y no se puede leer como listado, así que se pide su API pública y se muestra la lista
// propia de TGVideo (la misma de los listados web, navegable con el mando). Al elegir un partido se
// piden sus streams alternativos y se abre el selector de servidores con el nombre de cada uno.
import { fetchZicoEvents, zicoMatches, zicoMatchLinks } from './zicoApi.js';
import { showListing, showLoading, showNotice } from './webListing.js';

/**
 * Devuelve true si se ha encargado (lista mostrada o búsqueda cancelada) y false si hay que abrir la web.
 * onPick(match, { links, linkNames }) abre el partido elegido.
 */
export async function tryOpenZicoListing({ url, title, host, onPick, onOpenWeb, onAddToAgenda, view = null }) {
  // Reapertura (volver del reproductor): la lista ya leída, sin esperar a la API
  if (view?.matches?.length && view.url === url && view.kind === 'zico') {
    showZico({ title, host, matches: view.matches, onPick, onOpenWeb, onAddToAgenda, prevFocus: document.activeElement, view });
    return true;
  }
  const loading = showLoading(title, host);
  let matches = [];
  let reason = '';
  try {
    const { base, events } = await fetchZicoEvents(url);
    matches = zicoMatches(events, base);
    if (!matches.length) reason = 'ZicoTV no tiene ahora partidos con enlaces';
  } catch (err) {
    reason = err?.message || String(err);
    console.warn('[zicoListing] No se pudo leer la API:', reason);
  }
  if (loading.state.cancelled) return true;
  loading.close();
  if (!matches.length) {
    showNotice(`Sin lista de partidos: ${reason}. Se abre la web.`);
    return false;
  }
  if (view) Object.assign(view, { url, matches, item: view.url === url ? view.item : null, closed: false });
  showZico({ title, host, matches, onPick, onOpenWeb, onAddToAgenda, prevFocus: loading.prevFocus, view });
  return true;
}

function showZico({ title, host, matches, onPick, onOpenWeb, onAddToAgenda, prevFocus, view }) {
  showListing({
    title,
    host: `${host} · API`,
    matches,
    onPick: async (m) => {
      const { links, linkNames } = await zicoMatchLinks(m);
      onPick?.(m, { links: links.length ? links : [m.url], linkNames });
    },
    onOpenWeb,
    onAddToAgenda,
    prevFocus,
    view,
  });
}
