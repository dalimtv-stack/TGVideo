// src/sports/sportsDb.js
// TheSportsDB (https://www.thesportsdb.com): base de datos deportiva pública y gratuita.
// Se usa la clave pública "123" (sin alta ni pago). Límites de la versión gratuita: 30 consultas por
// minuto y pocos resultados por consulta (un equipo exacto por búsqueda, un partido por temporada…).
// Por eso aquí solo se AYUDA a rellenar: nombres oficiales, competición, jornada, resultado y escudos.
// Todo lo que devuelve se puede corregir a mano en «Datos del evento».
// Sin DOM: lo usa src/ui/sportsInfoModal.js. Funciona igual en web y APK (la API permite CORS).
//
// TheSportsDB solo entiende inglés: los equipos se traducen antes de buscar («España» → «Spain») y
// lo que devuelve se pasa al español («FIFA World Cup» → «Mundial 2026», ronda 200 → «Final»).
// Traducciones en src/sports/sportsDbLocale.js.
import {
  plain, teamToEnglish, teamToSpanish, leagueToSpanish, findCompetition, roundCodeFrom, roundToSpanish, COMPETITIONS,
} from './sportsDbLocale.js';

const BASE = 'https://www.thesportsdb.com/api/v1/json/123';
const TIMEOUT_MS = 10000;
const MIN_GAP_MS = 2100; // ≤ 30 consultas por minuto
const cache = new Map();
let lastCallAt = 0;

/** Deporte de TheSportsDB (inglés) → nombre que se usa en la videoteca. */
const SPORT_ES = {
  soccer: 'Fútbol',
  basketball: 'Baloncesto',
  'american football': 'Fútbol americano',
  'ice hockey': 'Hockey hielo',
  baseball: 'Béisbol',
  tennis: 'Tenis',
  motorsport: 'Motor',
  rugby: 'Rugby',
  handball: 'Balonmano',
  volleyball: 'Voleibol',
  fighting: 'Lucha',
  cycling: 'Ciclismo',
  golf: 'Golf',
  cricket: 'Críquet',
  'australian football': 'Fútbol australiano',
  'field hockey': 'Hockey hierba',
  darts: 'Dardos',
  snooker: 'Snooker',
  esports: 'eSports',
  futsal: 'Fútbol sala',
  athletics: 'Atletismo',
  swimming: 'Natación',
};

/** Deportes que se ofrecen en el selector (además de los que ya haya en la ficha). */
export const SPORT_CHOICES = [
  'Fútbol', 'Fútbol sala', 'Baloncesto', 'Balonmano', 'Voleibol', 'Tenis', 'Pádel', 'Motor',
  'Ciclismo', 'Atletismo', 'Rugby', 'Fútbol americano', 'Béisbol', 'Hockey hielo', 'Hockey hierba',
  'Golf', 'Lucha', 'Boxeo', 'Natación', 'eSports', 'Otro',
];

export function sportToSpanish(s) {
  const k = String(s || '').trim().toLowerCase();
  return SPORT_ES[k] || String(s || '').trim();
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const q = (s) => encodeURIComponent(String(s || '').trim().replace(/\s+/g, '_'));

async function getJson(path) {
  if (cache.has(path)) return cache.get(path);
  const wait = lastCallAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), TIMEOUT_MS) : null;
  try {
    const res = await fetch(`${BASE}/${path}`, { signal: ctrl?.signal, referrerPolicy: 'no-referrer' });
    if (res.status === 429) throw new Error(RATE_MSG);
    if (!res.ok) throw new Error(`TheSportsDB respondió ${res.status}.`);
    const text = await res.text();
    let data = {};
    // Al pasarse del límite responde un texto («error code: 1015») en vez de JSON
    try { data = text ? JSON.parse(text) : {}; } catch (_) { throw new Error(RATE_MSG); }
    cache.set(path, data);
    return data;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('TheSportsDB no responde. Prueba más tarde o rellena los datos a mano.');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const RATE_MSG = 'TheSportsDB pide esperar un minuto (límite de consultas gratuitas).';

const strOrEmpty = (v) => (v == null ? '' : String(v).trim());

const CUP_LEAGUES = new Set(COMPETITIONS.filter(c => c.cup).map(c => plain(c.en)));

/** Partido de TheSportsDB → campos de «Datos del evento», ya en español. */
export function eventToFields(e = {}) {
  const hs = strOrEmpty(e.intHomeScore);
  const as = strOrEmpty(e.intAwayScore);
  const season = strOrEmpty(e.strSeason);
  const home = teamToSpanish(strOrEmpty(e.strHomeTeam));
  const away = teamToSpanish(strOrEmpty(e.strAwayTeam));
  const leagueEn = strOrEmpty(e.strLeague);
  return {
    id: strOrEmpty(e.idEvent),
    sport: sportToSpanish(e.strSport),
    league: leagueToSpanish(leagueEn, season),
    leagueEn,
    seasonLabel: season.replace(/^(\d{4})-(\d{2})(\d{2})$/, '$1/$3'),
    round: roundToSpanish(e.intRound, { cup: CUP_LEAGUES.has(plain(leagueEn)) }),
    home,
    away,
    eventName: home && away ? `${home} vs ${away}` : strOrEmpty(e.strEvent),
    date: strOrEmpty(e.dateEvent),
    result: hs !== '' && as !== '' ? `${hs}-${as}` : '',
    venue: strOrEmpty(e.strVenue),
    leagueId: strOrEmpty(e.idLeague),
    leagueBadge: strOrEmpty(e.strLeagueBadge),
    // Póster vertical primero: es el formato de las portadas del carrusel (como las series)
    image: strOrEmpty(e.strPoster) || strOrEmpty(e.strThumb) || strOrEmpty(e.strSquare),
    homeBadge: strOrEmpty(e.strHomeTeamBadge),
    awayBadge: strOrEmpty(e.strAwayTeamBadge),
  };
}

/** Temporadas a probar para una fecha: año natural (2026, torneos y Mundial) y liga europea (2025-2026). */
export function seasonCandidates(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})/);
  if (!m) return [];
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const start = mo >= 7 ? y : y - 1;
  return [String(y), `${start}-${start + 1}`];
}

/** Temporada de una competición conocida: por la fecha o por un año escrito («Mundial 2026»). */
function competitionSeason(comp, date, text) {
  const d = String(date || '').match(/^(\d{4})-(\d{2})/);
  const typed = String(text || '').match(/\b((?:19|20)\d{2})\b/)?.[1];
  if (!comp.split) return typed || d?.[1] || '';
  if (d) { const y = Number(d[1]); const start = Number(d[2]) >= 7 ? y : y - 1; return `${start}-${start + 1}`; }
  return typed ? `${Number(typed) - 1}-${typed}` : '';
}

// ¿El partido es entre estos equipos? (en cualquier orden; nombres en inglés de TheSportsDB)
function playsBoth(e, homeEn, awayEn) {
  const teams = [plain(e?.strHomeTeam), plain(e?.strAwayTeam)];
  const has = (n) => !n || teams.some(t => t === plain(n) || t.includes(plain(n)) || plain(n).includes(t));
  return has(homeEn) && has(awayEn);
}

/**
 * Busca un partido. Acepta los nombres en español («España vs Argentina»), la competición
 * («Mundial 2026») y la ronda («Final»): con competición y ronda lo encuentra aunque falten equipos.
 * Devuelve hasta 8 partidos con eventToFields(); el más cercano a la fecha va primero.
 * onStep(texto) informa del paso (cada consulta gratuita tarda ~2 s).
 */
export async function searchMatch({ home = '', away = '', eventName = '', date = '', competition = '', round = '' } = {}, onStep = null) {
  const homeEn = teamToEnglish(home);
  const awayEn = teamToEnglish(away);
  const text = `${competition} ${eventName}`;
  const comp = findCompetition(text);
  const roundCode = roundCodeFrom(round) || roundCodeFrom(eventName);
  if (!(home && away) && !String(eventName || '').trim() && !(comp && (roundCode || date))) {
    throw new Error('Escribe los equipos, el nombre del evento o la competición y la ronda (p. ej. «Mundial 2026» + «Final»).');
  }
  const seen = new Map();
  const add = (list, filter = null) => {
    for (const e of (list || [])) if (e?.idEvent && !seen.has(e.idEvent) && (!filter || filter(e))) seen.set(e.idEvent, eventToFields(e));
  };
  const hitDate = () => !!date && [...seen.values()].some(ev => ev.date === date);
  const step = (msg) => { try { onStep?.(msg); } catch (_) {} };
  const both = (e) => playsBoth(e, homeEn, awayEn);

  // 1. Competición conocida + fecha: los partidos de ese día en esa competición (lo más fiable)
  if (comp && date) {
    step(`Buscando partidos de ${comp.es} del ${date}…`);
    const list = (await getJson(`eventsday.php?d=${encodeURIComponent(date)}&l=${comp.id}`))?.events;
    add(list, (home || away) ? both : null);
  }
  // 2. Por equipos (traducidos al inglés), en las temporadas posibles
  if (!hitDate() && home && away) {
    const pairs = [[homeEn, awayEn]];
    const rawH = home.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const rawA = away.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (plain(rawH) !== plain(homeEn) || plain(rawA) !== plain(awayEn)) pairs.push([rawH, rawA]);
    const seasons = comp ? [competitionSeason(comp, date, text)].filter(Boolean) : seasonCandidates(date);
    for (const [h, a] of pairs) {
      step(`Buscando ${h} vs ${a}…`);
      for (const season of seasons) {
        add((await getJson(`searchevents.php?e=${q(`${h} vs ${a}`)}&s=${encodeURIComponent(season)}`))?.event);
        if (hitDate()) break;
      }
      if (!seen.size) add((await getJson(`searchevents.php?e=${q(`${h} vs ${a}`)}`))?.event);
      if (seen.size) break;
    }
    // Si se jugó en el campo del otro equipo, al revés
    if (!seen.size) {
      step(`Buscando ${awayEn} vs ${homeEn}…`);
      for (const season of (seasons.length ? seasons : [''])) {
        add((await getJson(`searchevents.php?e=${q(`${awayEn} vs ${homeEn}`)}${season ? `&s=${encodeURIComponent(season)}` : ''}`))?.event);
        if (seen.size) break;
      }
    }
  }
  // 3. Competición + ronda («Final del Mundial 2026»): todos los partidos de esa ronda
  if (!seen.size && comp && roundCode) {
    const season = competitionSeason(comp, date, text);
    if (season) {
      step(`Buscando ${comp.es} ${season}…`);
      const list = (await getJson(`eventsround.php?id=${comp.id}&r=${roundCode}&s=${encodeURIComponent(season)}`))?.events;
      add(list, (home || away) ? both : null);
      if (!seen.size && (home || away)) add(list); // equipos mal escritos: mejor enseñar la ronda entera
    }
  }
  // 4. Solo nombre del evento (GP, combates…): tal cual y sin acentos
  if (!seen.size && String(eventName || '').trim() && !(home && away)) {
    step(`Buscando «${eventName}»…`);
    const name = eventName.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    for (const season of seasonCandidates(date)) {
      add((await getJson(`searchevents.php?e=${q(name)}&s=${encodeURIComponent(season)}`))?.event);
      if (hitDate()) break;
    }
    if (!seen.size) add((await getJson(`searchevents.php?e=${q(name)}`))?.event);
  }
  const list = [...seen.values()];
  const dist = (ev) => (date && ev.date ? Math.abs(Date.parse(ev.date) - Date.parse(date)) : Number.MAX_SAFE_INTEGER);
  return list.sort((a, b) => dist(a) - dist(b)).slice(0, 8);
}

/** Equipo por nombre (en español o inglés) → { name (en español), league, sport, badge, country } o null. */
export async function searchTeam(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const en = teamToEnglish(n);
  let t = (await getJson(`searchteams.php?t=${q(en)}`))?.teams?.[0];
  if (!t && plain(en) !== plain(n)) t = (await getJson(`searchteams.php?t=${q(n)}`))?.teams?.[0];
  if (!t) return null;
  return {
    name: teamToSpanish(strOrEmpty(t.strTeam)),
    league: leagueToSpanish(strOrEmpty(t.strLeague)),
    sport: sportToSpanish(t.strSport),
    badge: strOrEmpty(t.strBadge),
    country: strOrEmpty(t.strCountry),
  };
}

/**
 * Imágenes de una competición en TheSportsDB: póster vertical, escudo, logo y fondo.
 * Una sola consulta (lookupleague.php); {} si no hay o falla.
 */
export async function leagueArt(leagueId) {
  const id = String(leagueId || '').trim();
  if (!/^\d+$/.test(id)) return {};
  try {
    const l = (await getJson(`lookupleague.php?id=${id}`))?.leagues?.[0] || {};
    return {
      poster: strOrEmpty(l.strPoster),
      badge: strOrEmpty(l.strBadge),
      logo: strOrEmpty(l.strLogo),
      fanart: strOrEmpty(l.strFanart1),
    };
  } catch (_) { return {}; }
}
