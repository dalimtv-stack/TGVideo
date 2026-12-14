// src/sports/sportsDbLocale.js
// Traducción español ⇄ inglés para TheSportsDB, que solo entiende y devuelve nombres en inglés.
// - Selecciones: se sacan de Intl.DisplayNames (todos los países, sin listas que mantener) con los
//   nombres que usa TheSportsDB cuando no coinciden con los de Intl («Ivory Coast», «Turkey»…).
// - Clubes: solo los que cambian de nombre entre idiomas (Bayern Múnich, Atlético de Madrid…).
// - Competiciones y rondas: «FIFA World Cup» + 2026 → «Mundial 2026»; ronda 200 → «Final».
// Sin DOM: lo usa src/sports/sportsDb.js.

/** Minúsculas y sin acentos ni signos: «Atlético de Madrid» → «atletico de madrid». */
export function plain(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[’'´`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Nombre de TheSportsDB cuando no coincide con el inglés de Intl
const TSDB_COUNTRY = {
  CI: 'Ivory Coast', CZ: 'Czech Republic', BA: 'Bosnia-Herzegovina', TR: 'Turkey', CD: 'DR Congo',
  CG: 'Congo', IE: 'Republic of Ireland', US: 'USA', KR: 'South Korea', KP: 'North Korea', CW: 'Curacao',
  CV: 'Cape Verde', MK: 'North Macedonia', PS: 'Palestine', HK: 'Hong Kong', MO: 'Macau',
};
// Selecciones que no son países ISO
const EXTRA_TEAMS = [
  ['Inglaterra', 'England'], ['Escocia', 'Scotland'], ['Gales', 'Wales'], ['Irlanda del Norte', 'Northern Ireland'],
];
// Otras formas de escribirlas en español
const ES_ALIASES = {
  'eeuu': 'USA', 'ee uu': 'USA', 'usa': 'USA', 'estados unidos': 'USA', 'holanda': 'Netherlands',
  'paises bajos': 'Netherlands', 'corea': 'South Korea', 'corea del sur': 'South Korea', 'costa de marfil': 'Ivory Coast',
  'chequia': 'Czech Republic', 'republica checa': 'Czech Republic', 'turquia': 'Turkey', 'bosnia': 'Bosnia-Herzegovina',
  'irlanda': 'Republic of Ireland', 'rd congo': 'DR Congo', 'cabo verde': 'Cape Verde', 'macedonia': 'North Macedonia',
  'macedonia del norte': 'North Macedonia', 'curazao': 'Curacao', 'emiratos arabes': 'United Arab Emirates',
  'arabia': 'Saudi Arabia', 'arabia saudi': 'Saudi Arabia', 'arabia saudita': 'Saudi Arabia', 'rusia': 'Russia',
};
// Respaldo si el WebView no trae Intl.DisplayNames (muy antiguo)
const FALLBACK_COUNTRIES = [
  ['España', 'Spain'], ['Alemania', 'Germany'], ['Francia', 'France'], ['Italia', 'Italy'], ['Portugal', 'Portugal'],
  ['Países Bajos', 'Netherlands'], ['Bélgica', 'Belgium'], ['Croacia', 'Croatia'], ['Suiza', 'Switzerland'],
  ['Dinamarca', 'Denmark'], ['Suecia', 'Sweden'], ['Noruega', 'Norway'], ['Polonia', 'Poland'], ['Austria', 'Austria'],
  ['Grecia', 'Greece'], ['Serbia', 'Serbia'], ['Ucrania', 'Ukraine'], ['Hungría', 'Hungary'], ['Rumanía', 'Romania'],
  ['Argentina', 'Argentina'], ['Brasil', 'Brazil'], ['Uruguay', 'Uruguay'], ['Colombia', 'Colombia'], ['Chile', 'Chile'],
  ['Perú', 'Peru'], ['Ecuador', 'Ecuador'], ['Paraguay', 'Paraguay'], ['Bolivia', 'Bolivia'], ['Venezuela', 'Venezuela'],
  ['México', 'Mexico'], ['Canadá', 'Canada'], ['Estados Unidos', 'USA'], ['Costa Rica', 'Costa Rica'], ['Panamá', 'Panama'],
  ['Honduras', 'Honduras'], ['Jamaica', 'Jamaica'], ['Marruecos', 'Morocco'], ['Argelia', 'Algeria'], ['Túnez', 'Tunisia'],
  ['Egipto', 'Egypt'], ['Senegal', 'Senegal'], ['Nigeria', 'Nigeria'], ['Ghana', 'Ghana'], ['Camerún', 'Cameroon'],
  ['Sudáfrica', 'South Africa'], ['Japón', 'Japan'], ['Corea del Sur', 'South Korea'], ['Australia', 'Australia'],
  ['Irán', 'Iran'], ['Arabia Saudí', 'Saudi Arabia'], ['Catar', 'Qatar'], ['China', 'China'], ['Nueva Zelanda', 'New Zealand'],
  ['Turquía', 'Turkey'], ['Escocia', 'Scotland'], ['Myanmar', 'Myanmar'], ['Jordania', 'Jordan'], ['Uzbekistán', 'Uzbekistan'],
];
// Clubes: [nombre en español, nombre en TheSportsDB, otras formas en español…]
const CLUBS = [
  ['Atlético de Madrid', 'Atletico Madrid', 'atletico', 'atleti', 'atletico madrid'],
  ['Athletic Club', 'Athletic Bilbao', 'athletic de bilbao', 'athletic'],
  ['FC Barcelona', 'Barcelona', 'barca', 'barcelona'],
  ['Celta de Vigo', 'Celta Vigo', 'celta'],
  ['Deportivo Alavés', 'Alaves', 'alaves'],
  ['Real Betis', 'Real Betis', 'betis'],
  ['Bayern Múnich', 'Bayern Munich', 'bayern', 'bayern de munich'],
  ['Inter de Milán', 'Inter Milan', 'inter', 'inter milan'],
  ['AC Milan', 'AC Milan', 'milan'],
  ['Juventus', 'Juventus', 'juve'],
  ['Nápoles', 'Napoli', 'napoles'],
  ['AS Roma', 'Roma', 'roma'],
  ['Oporto', 'FC Porto', 'porto', 'fc oporto'],
  ['Sporting de Portugal', 'Sporting CP', 'sporting de lisboa', 'sporting lisboa'],
  ['París Saint-Germain', 'Paris SG', 'psg', 'paris saint germain', 'paris sg'],
  ['Olympique de Marsella', 'Marseille', 'marsella', 'olympique marsella'],
  ['Olympique de Lyon', 'Lyon', 'lyon'],
  ['Manchester United', 'Manchester United', 'man united', 'united'],
  ['Manchester City', 'Manchester City', 'man city', 'city'],
  ['Tottenham', 'Tottenham Hotspur', 'tottenham'],
  ['Borussia Dortmund', 'Borussia Dortmund', 'dortmund'],
  ['Bayer Leverkusen', 'Bayer Leverkusen', 'leverkusen'],
  ['Estrella Roja', 'Red Star Belgrade', 'estrella roja'],
];

let maps = null;
function buildMaps() {
  if (maps) return maps;
  const esToEn = new Map(); // plain(es) → nombre TheSportsDB
  const enToEs = new Map(); // plain(nombre TheSportsDB) → nombre en español
  const add = (es, en) => {
    if (!es || !en) return;
    if (!esToEn.has(plain(es))) esToEn.set(plain(es), en);
    if (!enToEs.has(plain(en))) enToEs.set(plain(en), es);
  };
  try {
    const esN = new Intl.DisplayNames(['es'], { type: 'region', fallback: 'none' });
    const enN = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const a of A) for (const b of A) {
      const code = a + b;
      let es; let en;
      try { es = esN.of(code); en = enN.of(code); } catch (_) { continue; }
      if (!es || !en || es === code || /desconocid|unknown/i.test(es + en)) continue;
      const tsdb = TSDB_COUNTRY[code] || en;
      add(es, tsdb);
      if (tsdb !== en) enToEs.set(plain(en), es); // también el inglés de Intl
    }
  } catch (_) { /* sin Intl.DisplayNames: solo el respaldo */ }
  for (const [es, en] of FALLBACK_COUNTRIES) add(es, en);
  for (const [es, en] of EXTRA_TEAMS) add(es, en);
  for (const [alias, en] of Object.entries(ES_ALIASES)) if (!esToEn.has(alias)) esToEn.set(alias, en);
  for (const [es, en, ...aliases] of CLUBS) {
    esToEn.set(plain(es), en);
    for (const a of aliases) esToEn.set(plain(a), en);
    enToEs.set(plain(en), es);
  }
  maps = { esToEn, enToEs };
  return maps;
}

/** Nombre de equipo escrito en español → nombre de TheSportsDB (o el mismo, sin acentos). */
export function teamToEnglish(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  const p = plain(n);
  const { esToEn } = buildMaps();
  // «Selección de España», «España Sub-21» no se tocan más allá del país
  const nat = p.replace(/^seleccion (?:de |espanola de )?/, '');
  return esToEn.get(p) || esToEn.get(nat) || n.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Nombre de equipo de TheSportsDB → español (países y clubes conocidos; el resto igual). */
export function teamToSpanish(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  const { enToEs } = buildMaps();
  const women = n.match(/^(.*?)\s+(?:Women|W)$/i);
  if (women) { const es = enToEs.get(plain(women[1])); if (es) return `${es} femenino`; }
  const u = n.match(/^(.*?)\s+(U\d{2})$/i);
  if (u) { const es = enToEs.get(plain(u[1])); if (es) return `${es} ${u[2].replace(/^U/i, 'Sub-')}`; }
  return enToEs.get(plain(n)) || n;
}

// ───────────── Competiciones ─────────────
// id: idLeague de TheSportsDB (para buscar por competición); cup: torneo de selecciones/copa que se
// nombra con el año («Mundial 2026»); split: temporada «2025-2026».
export const COMPETITIONS = [
  { id: '4429', en: 'FIFA World Cup', es: 'Mundial', cup: true, re: /\b(mundial|copa del mundo|world cup)\b(?!.*\bclub)/ },
  { id: '4503', en: 'FIFA Club World Cup', es: 'Mundial de Clubes', cup: true, re: /\bmundial de clubes|club world cup\b/ },
  { id: '4502', en: 'UEFA European Championships', es: 'Eurocopa', cup: true, re: /\beuro ?copa|\beuro ?20\d\d\b|european championship/ },
  { id: '4499', en: 'Copa America', es: 'Copa América', cup: true, re: /\bcopa america\b/ },
  { id: '4480', en: 'UEFA Champions League', es: 'Champions League', split: true, re: /\bchampions\b|liga de campeones|\bucl\b/ },
  { id: '4481', en: 'UEFA Europa League', es: 'Europa League', split: true, re: /\beuropa league\b|\buel\b/ },
  { id: '4483', en: 'Copa del Rey', es: 'Copa del Rey', split: true, re: /\bcopa del rey\b/ },
  { id: '4490', en: 'UEFA Nations League', es: 'Liga de Naciones', split: true, re: /\bnations league\b|liga de naciones/ },
  { id: '4501', en: 'Copa Libertadores', es: 'Copa Libertadores', re: /\blibertadores\b/ },
  { id: '4335', en: 'Spanish La Liga', es: 'LaLiga', split: true, re: /\bla ?liga\b(?! 2| hypermotion)/ },
  { id: '4328', en: 'English Premier League', es: 'Premier League', split: true, re: /\bpremier league\b|\bpremier\b/ },
  { id: '4332', en: 'Italian Serie A', es: 'Serie A', split: true, re: /\bserie a\b|\bcalcio\b/ },
  { id: '4331', en: 'German Bundesliga', es: 'Bundesliga', split: true, re: /\bbundesliga\b/ },
  { id: '4334', en: 'French Ligue 1', es: 'Ligue 1', split: true, re: /\bligue 1\b/ },
  { id: '4387', en: 'NBA', es: 'NBA', split: true, re: /\bnba\b/ },
  { id: '4370', en: 'Formula 1', es: 'Fórmula 1', re: /\bformula 1\b|\bf1\b/ },
];
// Otras competiciones que solo se traducen (sin búsqueda propia)
const LEAGUE_ES = {
  'uefa europa conference league': 'Conference League', 'uefa conference league': 'Conference League',
  'spanish la liga 2': 'LaLiga Hypermotion', 'spanish segunda division': 'LaLiga Hypermotion',
  'fifa womens world cup': 'Mundial femenino', 'uefa womens championship': 'Eurocopa femenina',
  'uefa womens champions league': 'Champions League femenina', 'spanish liga f': 'Liga F',
  'spanish liga acb': 'Liga Endesa', 'euroleague basketball': 'Euroliga', 'spanish super cup': 'Supercopa de España',
  'uefa super cup': 'Supercopa de Europa', 'african cup of nations': 'Copa África', 'africa cup of nations': 'Copa África',
  'afc asian cup': 'Copa Asiática', 'concacaf gold cup': 'Copa Oro', 'club friendlies': 'Amistosos de clubes',
  'international friendlies': 'Amistosos internacionales', 'motogp': 'MotoGP', 'olympics': 'Juegos Olímpicos',
};

/** «FIFA World Cup» + «2026» → «Mundial 2026»; «Spanish La Liga» → «LaLiga». */
export function leagueToSpanish(league, season = '') {
  const p = plain(league);
  if (!p) return '';
  const year = String(season || '').match(/^(\d{4})$/)?.[1] || '';
  const known = COMPETITIONS.find(c => plain(c.en) === p);
  if (known) return known.cup && year ? `${known.es} ${year}` : known.es;
  const q = p.match(/^fifa world cup qualifying (.+)$/);
  if (q) return `Clasificación Mundial (${q[1].toUpperCase()})`;
  return LEAGUE_ES[p] || String(league).trim();
}

/** Competición reconocida en un texto en español o inglés («Final Mundial 2026», «Champions»). */
export function findCompetition(text) {
  const p = plain(text);
  if (!p) return null;
  return COMPETITIONS.find(c => c.re.test(p)) || null;
}

// Rondas eliminatorias de TheSportsDB (intRound): mismos números en todas las competiciones
const KNOCKOUT = [
  { code: '200', es: 'Final', re: /\bfinal(?:isima)?\b(?!es)/ },
  { code: '150', es: 'Semifinal', re: /\bsemi ?final(?:es)?\b|\bsemis\b/ },
  { code: '125', es: 'Cuartos de final', re: /\bcuartos\b|quarter/ },
  { code: '16', es: 'Octavos de final', re: /\boctavos\b|round of 16/, cupOnly: true },
  { code: '32', es: 'Dieciseisavos de final', re: /\bdieciseisavos\b|round of 32/, cupOnly: true },
];

/** Ronda escrita («Final», «semifinales») → código intRound de TheSportsDB, o ''. */
export function roundCodeFrom(text) {
  const p = plain(text);
  if (!p) return '';
  // «Semifinal» contiene «final»: se comprueba de la más concreta a la más general
  for (const r of [...KNOCKOUT].reverse()) if (r.re.test(p)) return r.code;
  return '';
}

/** intRound de TheSportsDB → «Final», «Octavos de final» o el número de jornada. */
export function roundToSpanish(round, { cup = false } = {}) {
  const r = String(round ?? '').trim();
  if (!r || r === '0') return '';
  const k = KNOCKOUT.find(x => x.code === r && (!x.cupOnly || cup));
  if (k) return k.es;
  if (Number(r) >= 100) return ''; // otros códigos internos: mejor vacío que un número raro
  return r;
}
