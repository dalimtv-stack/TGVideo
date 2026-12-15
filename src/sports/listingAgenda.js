// src/sports/listingAgenda.js
// "➕ Añadir a la agenda" en los listados de partidos de las Fuentes URL (webListing.js).
// Escribe los partidos de la lista (nombre, competición, hora y enlace) en el canal central
// Eventos::Deportes::tgstorage con el mismo formato de texto que los eventos manuales, así se ven en
// todos los dispositivos. Si el partido ya está en la agenda por otra fuente, al leer el canal se une
// a ese evento (mergeDuplicates): no sale repetido, solo gana un enlace más.
import { addManualEventToStorage, getCachedEvents, invalidateEventsCache, isJunkCompetition } from './eventsSources.js';
import { cleanEventText, isMatchLine } from './eventsParser.js';

// Telegram admite 4096 caracteres por mensaje; se deja margen
const MAX_MESSAGE_CHARS = 3500;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function urlKey(url) {
  try {
    const u = new URL(url);
    return (u.hostname.replace(/^www\./, '') + u.pathname).toLowerCase().replace(/\/+$/, '');
  } catch (_) {
    return String(url || '').trim().toLowerCase();
  }
}

/** Nombre de competición seguro como cabecera: sin horas ni "vs" (el lector los tomaría por un partido). */
function safeHeader(text) {
  const t = cleanEventText(text)
    .replace(/\b([01]?\d|2[0-3])\s?[:.hH]\s?[0-5]\d\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t && !/\bvs\b/i.test(t) && !isJunkCompetition(t) ? t.slice(0, 90) : '';
}

/**
 * Prepara las líneas de texto. Devuelve { blocks, added, already, skipped }.
 * - already: partidos cuyo enlace ya está en la agenda de hoy.
 * - skipped: sin hora y sin dos equipos ("A vs B"): el lector de la agenda no podría situarlos.
 */
export function buildAgendaBlocks(matches, { fallbackCompetition = '', now = new Date() } = {}) {
  const known = new Set();
  for (const ev of getCachedEvents()?.events || []) {
    for (const l of ev.links || []) known.add(urlKey(l));
  }
  const nowTime = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const blocks = [];
  const seen = new Set();
  let already = 0;
  let skipped = 0;
  for (const m of matches || []) {
    if (!m?.url) continue;
    const key = urlKey(m.url);
    if (seen.has(key)) continue;
    seen.add(key);
    if (known.has(key)) { already++; continue; }
    const title = cleanEventText(m.title);
    // En directo sin hora en la web: se apunta con la hora actual para que salga como "En directo"
    const time = m.time || (m.live ? nowTime : '');
    if (!title || (!time && !isMatchLine(title))) { skipped++; continue; }
    blocks.push({
      competition: safeHeader(m.competition) || safeHeader(fallbackCompetition),
      text: `${time ? `${time} ` : ''}${title}\n${m.url}`,
    });
  }
  return { blocks, added: blocks.length, already, skipped };
}

/** Une los bloques en mensajes de menos de MAX_MESSAGE_CHARS, repitiendo la cabecera de competición. */
export function blocksToMessages(blocks) {
  const messages = [];
  let cur = '';
  let curHeader = null;
  for (const b of blocks) {
    const header = b.competition !== curHeader ? `${b.competition}\n` : '';
    const piece = `${header}${b.text}\n\n`;
    if (cur && cur.length + piece.length > MAX_MESSAGE_CHARS) {
      messages.push(cur.trim());
      cur = '';
      curHeader = null;
      // Mensaje nuevo: la cabecera se vuelve a escribir
      cur += `${b.competition ? `${b.competition}\n` : ''}${b.text}\n\n`;
    } else {
      cur += piece;
    }
    curHeader = b.competition;
  }
  if (cur.trim()) messages.push(cur.trim());
  return messages;
}

/**
 * Añade los partidos de un listado a la agenda del día.
 * @returns {Promise<{added:number, already:number, skipped:number}>}
 */
export async function addListingToAgenda(tg, { matches, title = '', host = '', onProgress } = {}) {
  if (!tg) throw new Error('Telegram no está conectado');
  const { blocks, added, already, skipped } = buildAgendaBlocks(matches, { fallbackCompetition: title || host });
  const messages = blocksToMessages(blocks);
  for (let i = 0; i < messages.length; i++) {
    onProgress?.({ index: i + 1, total: messages.length });
    await addManualEventToStorage(tg, messages[i]);
  }
  if (messages.length) invalidateEventsCache();
  return { added, already, skipped };
}
