// src/sports/telegraphAgenda.js
// Lector y parser de la agenda deportiva diaria de Telegra.ph.
// La URL sigue el formato: https://telegra.ph/Agenda-deportiva-la-flotilla-MM-DD
// (donde MM es el mes de 2 dígitos y DD el día de 2 dígitos).
//
// Extrae horas, competiciones, partidos y enlaces acestream:// y web.
// Permite enriquecer y completar mensajes de canales de Telegram que no incluyen hora o enlaces acestream.

import { fetchPageHtml } from './webExtractor.js';
import { cleanEventText } from './eventsParser.js';

const TIME_LINE_RE = /(?:^|[^\d])([01]?\d|2[0-3])\s?[:.hH]\s?([0-5]\d)(?!\d)\s*(?:h\b|hrs?\b)?(?:\s*\|\s*|\s+)(.*)/i;
const URL_RE = /\b(?:https?|acestream):\/\/[^\s<>"'`]+/gi;
const SPORT_PREFIX_RE = /^(?:⚽|🏀|🏊|🎾|🥊|🏎️|🏍️|⛳|🏈|🏉|🤾|🏐|🚴)/u;
const EMOJI_CLEAN_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu;

const CACHE_TTL_MS = 10 * 60 * 1000;
let cachedAgenda = { key: '', at: 0, events: [] };

export function getTelegraphSlugsForDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return [
    `Agenda-deportiva-la-flotilla-${mm}-${dd}`,
    `Agenda-deportiva-la-flotilla-${dd}-${mm}`,
  ];
}

function normalizeTeam(name) {
  let s = String(name || '').toLowerCase();
  s = s.replace(/\b(cf|fc|sc|cd|rcd|ud|ad|vfl|rb|ac|at\.?|atletico|atlético)\b/gi, '');
  s = s.replace(EMOJI_CLEAN_RE, ' ');
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^a-z0-9]+/g, ' ');
  const tokens = s.split(/\s+/).filter(w => w.length > 1 && !['de', 'la', 'del', 'los', 'las', 'el', 'y', 'en'].includes(w));
  return new Set(tokens);
}

// Separa "A vs B", "A 🆚 B", "A v B" o, si no hay ninguno, "A - B" (formato de las guías de TV).
function splitTeams(title) {
  const t = String(title || '');
  let parts = t.split(/🆚|\bvs\.?\b|\bv\.?s\.?\b/i);
  if (parts.length < 2) parts = t.split(/\s+v\s+/i);
  if (parts.length < 2) {
    const dash = t.split(/\s+[-–]\s+/);
    if (dash.length === 2) parts = dash;
  }
  return parts;
}

/** Comprueba si dos descripciones de partido enfrentan a los mismos equipos. */
export function matchEventTeams(titleA, titleB) {
  const partsA = splitTeams(titleA);
  const partsB = splitTeams(titleB);
  if (partsA.length < 2 || partsB.length < 2) return false;

  const t1A = normalizeTeam(partsA[0]);
  const t2A = normalizeTeam(partsA[1]);
  const t1B = normalizeTeam(partsB[0]);
  const t2B = normalizeTeam(partsB[1]);

  const hasIntersection = (set1, set2) => {
    for (const item of set1) {
      if (set2.has(item)) return true;
    }
    return false;
  };

  const m1 = hasIntersection(t1A, t1B);
  const m2 = hasIntersection(t2A, t2B);
  if (m1 && m2) return true;

  const m1Rev = hasIntersection(t1A, t2B);
  const m2Rev = hasIntersection(t2A, t1B);
  return m1Rev && m2Rev;
}

/** Parsea nodos JSON de la API de Telegraph o un texto completo con saltos de línea. */
export function parseTelegraphContent(nodesOrText) {
  let lines = [];
  if (typeof nodesOrText === 'string') {
    lines = nodesOrText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  } else if (Array.isArray(nodesOrText)) {
    const textParts = [];
    const walk = node => {
      if (!node) return;
      if (typeof node === 'string') {
        textParts.push(node);
        return;
      }
      const tag = node.tag;
      const isBlock = ['p', 'h3', 'h4', 'header', 'figure', 'div'].includes(tag);
      if (isBlock) textParts.push('\n');
      if (tag === 'br') textParts.push('\n');
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
      if (isBlock) textParts.push('\n');
    };
    for (const node of nodesOrText) walk(node);
    lines = textParts.join('').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  }

  const events = [];
  let curSport = '';
  let curComp = '';
  let curEv = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.includes('━━━') || /FIN DE LA JORNADA|AGENDA DEPORTIVA/i.test(line)) continue;

    if (SPORT_PREFIX_RE.test(line)) {
      curSport = cleanEventText(line);
      continue;
    }
    if (line.startsWith('🏆')) {
      curComp = cleanEventText(line.replace('🏆', ''));
      continue;
    }

    const timeMatch = line.match(TIME_LINE_RE);
    if (timeMatch) {
      if (curEv && curEv.links.length) events.push(curEv);
      const h = Number(timeMatch[1]);
      const m = Number(timeMatch[2]);
      const title = cleanEventText(timeMatch[3]);
      curEv = {
        time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
        minutes: h * 60 + m,
        title,
        sport: curSport,
        competition: curComp,
        links: [],
      };
      continue;
    }

    const urls = (line.match(URL_RE) || []).map(u => u.replace(/[),.;:!?»”’\]]+$/u, '')).filter(Boolean);
    if (urls.length && curEv) {
      curEv.links.push(...urls);
    }
  }

  if (curEv && curEv.links.length) events.push(curEv);
  return events;
}

export function parseTelegraphHtml(html) {
  if (!html) return [];
  const articleMatch = String(html).match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  const content = articleMatch ? articleMatch[1] : html;
  const text = content
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"');
  return parseTelegraphContent(text);
}

/**
 * Descarga y parsea la agenda diaria de Telegra.ph.
 * Primero usa la API pública oficial (CORS abierto para navegadores y móvil).
 * Si falla, usa fetchPageHtml con proxies/CapacitorHttp como respaldo.
 */
export async function fetchDailyTelegraphAgenda(date = new Date()) {
  const slugs = getTelegraphSlugsForDate(date);
  const primarySlug = slugs[0];
  if (cachedAgenda.key === primarySlug && Date.now() - cachedAgenda.at < CACHE_TTL_MS) {
    return cachedAgenda.events;
  }

  for (const slug of slugs) {
    try {
      // 1. API oficial pública de Telegraph
      const apiUrl = `https://api.telegra.ph/getPage/${slug}?return_content=true`;
      let data = null;
      try {
        const res = await fetch(apiUrl, { credentials: 'omit' });
        if (res.ok) {
          const json = await res.json();
          if (json?.ok && json?.result?.content) {
            data = json.result.content;
          }
        }
      } catch (_) {}

      if (data) {
        const events = parseTelegraphContent(data);
        if (events.length) {
          cachedAgenda = { key: primarySlug, at: Date.now(), events };
          return events;
        }
      }

      // 2. Fallback descargando la página web
      const pageUrl = `https://telegra.ph/${slug}`;
      const html = await fetchPageHtml(pageUrl, 6000);
      if (html) {
        const events = parseTelegraphHtml(html);
        if (events.length) {
          cachedAgenda = { key: primarySlug, at: Date.now(), events };
          return events;
        }
      }
    } catch (e) {
      console.warn(`[telegraphAgenda] Error leyendo ${slug}:`, e);
    }
  }

  return [];
}

/**
 * Cruza una lista de eventos (p. ej. leídos de Telegram) con las guías (Telegra.ph y Fuentes Guía TV).
 * Asigna hora, minutos y enlaces Acestram coincidentes a los eventos que no los tenían.
 */
export function enrichEventsWithGuide(events, guideEvents) {
  if (!Array.isArray(events) || !events.length || !Array.isArray(guideEvents) || !guideEvents.length) {
    return events;
  }
  for (const ev of events) {
    // Si el evento ya tiene hora, solo vale una entrada de la guía a menos de 1 h (mismo partido)
    const candidates = guideEvents.filter(g => matchEventTeams(ev.title, g.title)
      && (ev.minutes == null || g.minutes == null || Math.abs(ev.minutes - g.minutes) <= 60));
    const matched = candidates.sort((a, b) => Math.abs((a.minutes ?? 0) - (ev.minutes ?? 0)) - Math.abs((b.minutes ?? 0) - (ev.minutes ?? 0)))[0];
    if (matched) {
      if (!ev.time || ev.time === '--:--') {
        ev.time = matched.time;
        ev.minutes = matched.minutes;
      }
      if (!ev.competition && matched.competition) {
        ev.competition = matched.competition;
      }
      if (!ev.sport && matched.sport) ev.sport = matched.sport;
      if (matched.guideSource) ev.guideSource = matched.guideSource;
      if (Array.isArray(matched.links) && matched.links.length) {
        ev.links = [...new Set([...(ev.links || []), ...matched.links])];
      }
      ev.enriched = true;
    }
  }
  return events;
}
