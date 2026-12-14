// src/sports/sportsDb.js
// TheSportsDB (https://www.thesportsdb.com): base de datos deportiva pública y gratuita.
// Se usa la clave pública "123" (sin alta ni pago). Límites de la versión gratuita: 30 consultas por
// minuto y pocos resultados por consulta (un equipo exacto por búsqueda, un partido por temporada…).
// Por eso aquí solo se AYUDA a rellenar: nombres oficiales, competición, jornada, resultado y escudos.
// Todo lo que devuelve se puede corregir a mano en «Datos del evento».
// Sin DOM: lo usa src/ui/sportsInfoModal.js. Funciona igual en web y APK (la API permite CORS).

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
    if (res.status === 429) throw new Error('TheSportsDB pide esperar un minuto (límite de consultas gratuitas).');
    if (!res.ok) throw new Error(`TheSportsDB respondió ${res.status}.`);
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    cache.set(path, data);
    return data;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('TheSportsDB no responde. Prueba más tarde o rellena los datos a mano.');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const strOrEmpty = (v) => (v == null ? '' : String(v).trim());

/** Partido de TheSportsDB → campos de «Datos del evento». */
export function eventToFields(e = {}) {
  const hs = strOrEmpty(e.intHomeScore);
  const as = strOrEmpty(e.intAwayScore);
  return {
    id: strOrEmpty(e.idEvent),
    sport: sportToSpanish(e.strSport),
    league: strOrEmpty(e.strLeague),
    seasonLabel: strOrEmpty(e.strSeason).replace(/^(\d{4})-(\d{2})(\d{2})$/, '$1/$3'),
    round: strOrEmpty(e.intRound) && strOrEmpty(e.intRound) !== '0' ? strOrEmpty(e.intRound) : '',
    home: strOrEmpty(e.strHomeTeam),
    away: strOrEmpty(e.strAwayTeam),
    eventName: strOrEmpty(e.strEvent),
    date: strOrEmpty(e.dateEvent),
    result: hs !== '' && as !== '' ? `${hs}-${as}` : '',
    venue: strOrEmpty(e.strVenue),
    leagueBadge: strOrEmpty(e.strLeagueBadge),
    image: strOrEmpty(e.strThumb) || strOrEmpty(e.strPoster) || strOrEmpty(e.strSquare),
    homeBadge: strOrEmpty(e.strHomeTeamBadge),
    awayBadge: strOrEmpty(e.strAwayTeamBadge),
  };
}

/** Temporadas a probar para una fecha: liga europea (2025-2026) y año natural (2026). */
export function seasonCandidates(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})/);
  if (!m) return [];
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const start = mo >= 7 ? y : y - 1;
  return [`${start}-${start + 1}`, String(y)];
}

/**
 * Busca un partido por equipos (y fecha si se conoce). Devuelve una lista de partidos con
 * eventToFields(); el que coincide con la fecha va primero.
 */
export async function searchMatch({ home = '', away = '', eventName = '', date = '' } = {}) {
  const name = home && away ? `${home} vs ${away}` : eventName;
  if (!String(name || '').trim()) throw new Error('Escribe los equipos o el nombre del evento.');
  const seen = new Map();
  const add = (list) => { for (const e of (list || [])) if (e?.idEvent && !seen.has(e.idEvent)) seen.set(e.idEvent, eventToFields(e)); };
  for (const season of seasonCandidates(date)) {
    add((await getJson(`searchevents.php?e=${q(name)}&s=${encodeURIComponent(season)}`))?.event);
    if (date && [...seen.values()].some(ev => ev.date === date)) break;
  }
  if (!seen.size) add((await getJson(`searchevents.php?e=${q(name)}`))?.event);
  // Si el partido se jugó en el campo del otro equipo, probar al revés
  if (!seen.size && home && away) {
    for (const season of seasonCandidates(date)) add((await getJson(`searchevents.php?e=${q(`${away} vs ${home}`)}&s=${encodeURIComponent(season)}`))?.event);
  }
  const list = [...seen.values()];
  const dist = (ev) => (date && ev.date ? Math.abs(Date.parse(ev.date) - Date.parse(date)) : Number.MAX_SAFE_INTEGER);
  return list.sort((a, b) => dist(a) - dist(b)).slice(0, 8);
}

/** Equipo por nombre exacto → { name, league, sport, badge, country } o null. */
export async function searchTeam(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const t = (await getJson(`searchteams.php?t=${q(n)}`))?.teams?.[0];
  if (!t) return null;
  return {
    name: strOrEmpty(t.strTeam),
    league: strOrEmpty(t.strLeague),
    sport: sportToSpanish(t.strSport),
    badge: strOrEmpty(t.strBadge),
    country: strOrEmpty(t.strCountry),
  };
}
