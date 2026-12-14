// src/sports/sportsGroups.js
// Agrupa las fichas de deportes por deporte. Cada ficha ya es una competición («Mundial 2026»,
// «LaLiga»…: la línea «Sección:» del caption), así que el resultado es «Fútbol → Mundial 2026,
// LaLiga…», «Baloncesto → NBA…». Lo usa la pestaña Deportes (web y skin Android TV).
// Sin DOM.
import { captionFields, normArt } from './sportsArtKeys.js';
import { SPORT_CHOICES, sportToSpanish } from './sportsDb.js';

export const OTHER_SPORTS = 'Otros deportes';
const GENERIC_GROUPS = new Set(['', 'sin grupo', 'deportes', 'deporte', 'sports', 'sport', 'general']);

function canonicalSport(s) {
  const es = sportToSpanish(s);
  const n = normArt(es);
  if (!n) return '';
  return SPORT_CHOICES.find(c => normArt(c) === n) || (es.charAt(0).toUpperCase() + es.slice(1));
}

/** Deporte de una ficha: el más repetido en «Deporte:» de sus vídeos; si no, el grupo del canal. */
export function sportOfTitle(t) {
  if (!t) return OTHER_SPORTS;
  const count = new Map();
  for (const f of (t.archivos || [])) {
    const s = canonicalSport(captionFields(f?.rawCaption || f?.caption || '').deporte);
    if (s) count.set(s, (count.get(s) || 0) + 1);
  }
  let sport = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  if (!sport) {
    const g = String(t.grupo || t.channel?.group || '').trim();
    if (!GENERIC_GROUPS.has(normArt(g))) sport = canonicalSport(g);
  }
  return sport || OTHER_SPORTS;
}

const lastActivity = (t) => Number(t?.ultimoMensajeFecha) || 0;

/**
 * [{ sport, slug, items }]: deportes ordenados por la competición con vídeos más recientes
 * («Otros deportes» siempre al final). Dentro, las competiciones en el orden de `list`
 * (o por actividad reciente si sortItems es true).
 */
export function groupSportsTitles(list = [], { sortItems = false } = {}) {
  const groups = new Map();
  for (const t of list) {
    const sport = sportOfTitle(t);
    if (!groups.has(sport)) groups.set(sport, []);
    groups.get(sport).push(t);
  }
  const out = [...groups.entries()].map(([sport, items]) => ({
    sport,
    slug: normArt(sport).replace(/[^a-z0-9]+/g, '-') || 'otros',
    items: sortItems ? [...items].sort((a, b) => lastActivity(b) - lastActivity(a)) : items,
    latest: items.reduce((m, t) => Math.max(m, lastActivity(t)), 0),
  }));
  return out.sort((a, b) => (a.sport === OTHER_SPORTS) - (b.sport === OTHER_SPORTS) || b.latest - a.latest);
}
