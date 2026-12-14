// src/sports/teamNames.js
// Normaliza los nombres de equipos en los títulos de Eventos.
//
// Algunas fuentes (canales de Telegram con traducción automática) traducen literalmente los
// equipos de las ligas de EE. UU.: "Calor de Miami" (Miami Heat), "Vaqueros de Dallas"
// (Dallas Cowboys)… Estos nombres propios NO se traducen: se devuelven a su nombre oficial.
// Solo los equipos españoles que llegan en inglés se pasan a castellano ("Atletico Madrid" →
// "Atlético de Madrid", "Seville" → "Sevilla", "Spain" → "España").
//
// Se trabaja lado a lado del enfrentamiento ("A vs B" o "A - B") y cada lado tiene que coincidir
// entero, para no tocar nunca nombres que no conocemos.

// ---------------------------------------------------------------------------
// Ligas de EE. UU.: [nombre oficial, ciudades (inglés y castellano), apodos (oficial y traducciones)]
// ---------------------------------------------------------------------------
const US_TEAMS = {
  nba: [
    ['Atlanta Hawks', ['atlanta'], ['hawks', 'halcones']],
    ['Boston Celtics', ['boston'], ['celtics', 'celtas']],
    ['Brooklyn Nets', ['brooklyn'], ['nets', 'redes']],
    ['Charlotte Hornets', ['charlotte'], ['hornets', 'avispones', 'avispas']],
    ['Chicago Bulls', ['chicago'], ['bulls', 'toros']],
    ['Cleveland Cavaliers', ['cleveland'], ['cavaliers', 'cavs', 'caballeros', 'caballeria']],
    ['Dallas Mavericks', ['dallas'], ['mavericks', 'mavs', 'inconformistas', 'disidentes', 'independientes', 'aventureros', 'rebeldes', 'vaqueros independientes']],
    ['Denver Nuggets', ['denver'], ['nuggets', 'pepitas']],
    ['Detroit Pistons', ['detroit'], ['pistons', 'pistones']],
    ['Golden State Warriors', ['golden state', 'estado dorado'], ['warriors', 'guerreros']],
    ['Houston Rockets', ['houston'], ['rockets', 'cohetes']],
    ['Indiana Pacers', ['indiana'], ['pacers', 'marcapasos']],
    ['LA Clippers', ['los angeles', 'la', 'l a'], ['clippers', 'clipers', 'cliper', 'clipper', 'cortadoras', 'recortadoras', 'cortaunas', 'tijeras', 'veleros']],
    ['Los Angeles Lakers', ['los angeles', 'la', 'l a'], ['lakers', 'laguneros']],
    ['Memphis Grizzlies', ['memphis', 'menfis'], ['grizzlies', 'osos grizzly', 'osos grizzlies', 'osos pardos', 'osos grises']],
    ['Miami Heat', ['miami'], ['heat', 'calor']],
    ['Milwaukee Bucks', ['milwaukee'], ['bucks', 'ciervos', 'venados', 'gamos']],
    ['Minnesota Timberwolves', ['minnesota'], ['timberwolves', 'wolves', 'lobos', 'lobos grises', 'lobos de madera']],
    ['New Orleans Pelicans', ['new orleans', 'nueva orleans'], ['pelicans', 'pelicanos']],
    ['New York Knicks', ['new york', 'nueva york'], ['knicks', 'knickerbockers']],
    ['Oklahoma City Thunder', ['oklahoma city', 'ciudad de oklahoma', 'oklahoma'], ['thunder', 'trueno', 'truenos']],
    ['Orlando Magic', ['orlando'], ['magic', 'magia']],
    ['Philadelphia 76ers', ['philadelphia', 'filadelfia'], ['76ers', '76', 'sixers', 'setenta y seis', 'setentaiseis']],
    ['Phoenix Suns', ['phoenix', 'fenix'], ['suns', 'soles']],
    ['Portland Trail Blazers', ['portland'], ['trail blazers', 'blazers', 'pioneros', 'senderistas']],
    ['Sacramento Kings', ['sacramento'], ['kings', 'reyes']],
    ['San Antonio Spurs', ['san antonio'], ['spurs', 'espuelas']],
    ['Toronto Raptors', ['toronto'], ['raptors', 'rapaces', 'raptores']],
    ['Utah Jazz', ['utah'], ['jazz']],
    ['Washington Wizards', ['washington'], ['wizards', 'magos', 'hechiceros']],
  ],
  nfl: [
    ['Arizona Cardinals', ['arizona'], ['cardinals', 'cardenales']],
    ['Atlanta Falcons', ['atlanta'], ['falcons', 'halcones']],
    ['Baltimore Ravens', ['baltimore'], ['ravens', 'cuervos']],
    ['Buffalo Bills', ['buffalo', 'bufalo'], ['bills', 'billetes', 'facturas']],
    ['Carolina Panthers', ['carolina'], ['panthers', 'panteras']],
    ['Chicago Bears', ['chicago'], ['bears', 'osos']],
    ['Cincinnati Bengals', ['cincinnati'], ['bengals', 'bengalies', 'bengalas']],
    ['Cleveland Browns', ['cleveland'], ['browns', 'marrones', 'cafes']],
    ['Dallas Cowboys', ['dallas'], ['cowboys', 'vaqueros']],
    ['Denver Broncos', ['denver'], ['broncos']],
    ['Detroit Lions', ['detroit'], ['lions', 'leones']],
    ['Green Bay Packers', ['green bay', 'bahia verde'], ['packers', 'empacadores', 'empaquetadores']],
    ['Houston Texans', ['houston'], ['texans', 'texanos']],
    ['Indianapolis Colts', ['indianapolis'], ['colts', 'potros']],
    ['Jacksonville Jaguars', ['jacksonville'], ['jaguars', 'jaguares']],
    ['Kansas City Chiefs', ['kansas city', 'ciudad de kansas', 'kansas'], ['chiefs', 'jefes']],
    ['Las Vegas Raiders', ['las vegas'], ['raiders', 'asaltantes', 'invasores', 'saqueadores', 'incursores']],
    ['Los Angeles Chargers', ['los angeles', 'la', 'l a'], ['chargers', 'cargadores']],
    ['Los Angeles Rams', ['los angeles', 'la', 'l a'], ['rams', 'carneros']],
    ['Miami Dolphins', ['miami'], ['dolphins', 'delfines']],
    ['Minnesota Vikings', ['minnesota'], ['vikings', 'vikingos']],
    ['New England Patriots', ['new england', 'nueva inglaterra'], ['patriots', 'patriotas']],
    ['New Orleans Saints', ['new orleans', 'nueva orleans'], ['saints', 'santos']],
    ['New York Giants', ['new york', 'nueva york'], ['giants', 'gigantes']],
    ['New York Jets', ['new york', 'nueva york'], ['jets', 'chorros', 'aviones']],
    ['Philadelphia Eagles', ['philadelphia', 'filadelfia'], ['eagles', 'aguilas']],
    ['Pittsburgh Steelers', ['pittsburgh', 'pittsburgo'], ['steelers', 'acereros']],
    ['San Francisco 49ers', ['san francisco'], ['49ers', 'niners', 'cuarenta y nueve']],
    ['Seattle Seahawks', ['seattle'], ['seahawks', 'halcones marinos', 'gavilanes marinos']],
    ['Tampa Bay Buccaneers', ['tampa bay', 'bahia de tampa', 'tampa'], ['buccaneers', 'bucs', 'bucaneros']],
    ['Tennessee Titans', ['tennessee'], ['titans', 'titanes']],
    ['Washington Commanders', ['washington'], ['commanders', 'comandantes']],
  ],
};

// ---------------------------------------------------------------------------
// Equipos españoles escritos en inglés (o con su nombre internacional) → castellano.
// Clave normalizada (sin tildes, minúsculas) → nombre que se muestra.
// ---------------------------------------------------------------------------
const SPANISH_TEAMS = {
  'spain': 'España',
  'atletico madrid': 'Atlético de Madrid',
  'atletico de madrid': 'Atlético de Madrid',
  'atl madrid': 'Atlético de Madrid',
  'athletic bilbao': 'Athletic Club',
  'athletic club bilbao': 'Athletic Club',
  'seville': 'Sevilla',
  'seville fc': 'Sevilla',
  'sevilla fc': 'Sevilla',
  'celta vigo': 'Celta de Vigo',
  'rc celta': 'Celta de Vigo',
  'deportivo alaves': 'Alavés',
  'alaves': 'Alavés',
  'cadiz': 'Cádiz',
  'cadiz cf': 'Cádiz',
  'almeria': 'Almería',
  'ud almeria': 'Almería',
  'malaga': 'Málaga',
  'malaga cf': 'Málaga',
  'leganes': 'Leganés',
  'cd leganes': 'Leganés',
  'cordoba': 'Córdoba',
  'cordoba cf': 'Córdoba',
  'deportivo la coruna': 'Deportivo de La Coruña',
  'deportivo de la coruna': 'Deportivo de La Coruña',
  'deportivo coruna': 'Deportivo de La Coruña',
  'rc deportivo': 'Deportivo de La Coruña',
  'sporting gijon': 'Sporting de Gijón',
  'sporting de gijon': 'Sporting de Gijón',
  'racing santander': 'Racing de Santander',
  'real racing club': 'Racing de Santander',
  'mirandes': 'Mirandés',
  'cd mirandes': 'Mirandés',
  'castellon': 'Castellón',
  'cd castellon': 'Castellón',
  'real madrid cf': 'Real Madrid',
  'villarreal cf': 'Villarreal',
  'valencia cf': 'Valencia',
  'getafe cf': 'Getafe',
  'girona fc': 'Girona',
  'ca osasuna': 'Osasuna',
  'ud las palmas': 'Las Palmas',
  'levante ud': 'Levante',
  'elche cf': 'Elche',
  'sd eibar': 'Eibar',
  'cd tenerife': 'Tenerife',
  'sd huesca': 'Huesca',
  'granada cf': 'Granada',
  'burgos cf': 'Burgos',
  'rcd mallorca': 'Mallorca',
  'rcd espanyol': 'Espanyol',
  'espanyol barcelona': 'Espanyol',
  'rcd espanyol barcelona': 'Espanyol',
  'rcd espanyol de barcelona': 'Espanyol',
  'real club deportivo espanyol': 'Espanyol',
  'rcd mallorca palma': 'Mallorca',
  'real betis balompie': 'Real Betis',
  'betis': 'Real Betis',
  'athletic de bilbao': 'Athletic Club',
  'celta de vigo': 'Celta de Vigo',
  'rayo vallecano de madrid': 'Rayo Vallecano',
  'unicaja malaga': 'Unicaja Málaga',
};

// ---------------------------------------------------------------------------
// Traducción automática de "Real" / "RCD" al inglés: "Royal Espanyol", "Royal Madrid", "Royal Society"…
// Clave = lo que queda tras quitar "Royal" (o "Royal Club Deportivo", "Royal Sports Club"…).
// ---------------------------------------------------------------------------
const ROYAL_TEAMS = {
  'espanyol': 'Espanyol',
  'espanyol barcelona': 'Espanyol',
  'espanyol de barcelona': 'Espanyol',
  'madrid': 'Real Madrid',
  'betis': 'Real Betis',
  'betis balompie': 'Real Betis',
  'sociedad': 'Real Sociedad',
  'society': 'Real Sociedad',
  'valladolid': 'Real Valladolid',
  'oviedo': 'Real Oviedo',
  'zaragoza': 'Real Zaragoza',
  'mallorca': 'Mallorca',
  'murcia': 'Real Murcia',
  'sporting': 'Sporting de Gijón',
  'sporting gijon': 'Sporting de Gijón',
  'racing': 'Racing de Santander',
  'racing santander': 'Racing de Santander',
  'santander racing': 'Racing de Santander',
  'union': 'Real Unión',
  'jaen': 'Real Jaén',
  'aviles': 'Real Avilés',
  'celta': 'Celta de Vigo',
  'celta vigo': 'Celta de Vigo',
  'deportivo': 'Deportivo de La Coruña',
  'deportivo la coruna': 'Deportivo de La Coruña',
};
// "Royal", "Royal Club", "Royal Club Deportivo", "Royal Sports Club", "Royal Football Club"… delante del nombre
const ROYAL_PREFIX_RE = /^(?:the\s+)?royal\s+(?:(?:club|sports?|sporting\s+club|football|soccer|deportivo|deportive|deportiva)\s+)*(?:club\s+)?/;

function royalTeam(key) {
  if (!/^(?:the\s+)?royal\s/.test(key)) return '';
  const rest = key.replace(ROYAL_PREFIX_RE, '').trim();
  return ROYAL_TEAMS[rest] || SPANISH_TEAMS[rest] || '';
}

/** Equipo español escrito en inglés o traducido ("Royal Espanyol") → nombre en castellano, o '' si no se conoce. */
function spanishTeam(name) {
  const key = norm(name);
  return SPANISH_TEAMS[key] || royalTeam(key) || '';
}

function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ñ/g, 'n')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = list => list.map(x => esc(x).replace(/ /g, '\\s+')).join('|');
const ART = '(?:(?:los|las|el|la|the)\\s+)?';
// "Los del 76 de Filadelfia": artículo + "del"/"de" delante del apodo
const ART_NICK = '(?:(?:los|las|el|la|the)\\s+)?(?:(?:del|de)\\s+)?';

// Por cada equipo: patrones "apodo de ciudad" ("calor de miami", "lakers de los angeles")
// y "ciudad apodo" ("miami calor", "miami heat").
const US_PATTERNS = [];
for (const [league, teams] of Object.entries(US_TEAMS)) {
  for (const [name, cities, nicks] of teams) {
    const c = alt(cities);
    const n = alt(nicks);
    US_PATTERNS.push({
      league,
      name,
      re: new RegExp(`^${ART_NICK}(?:${n})\\s+(?:de|del|of)\\s+${ART}(?:${c})$|^${ART}(?:${c})\\s+(?:${n})$`),
    });
  }
}

// Ciudad → equipos de cada liga, para el último recurso (ver cityCandidates)
const CITY_TEAMS = {};
for (const [league, teams] of Object.entries(US_TEAMS)) {
  for (const [name, cities] of teams) {
    for (const c of cities) {
      const key = `${league}|${c}`;
      (CITY_TEAMS[key] ||= []).push({ league, name });
    }
  }
}

/**
 * Último recurso, solo cuando ya se sabe la liga (competición "NBA"/"NFL" o el otro equipo):
 * traducciones nuevas que no están en la tabla ("Aventureros de Dallas") se resuelven por la
 * ciudad si en esa liga solo hay un equipo de esa ciudad. Con dos (Los Ángeles, Nueva York) no se toca.
 * Solo la forma "Apodo de Ciudad" con un apodo de 1 a 3 palabras, y solo con la liga segura
 * (competición que dice NBA/NFL o el otro equipo ya reconocido), nunca por un genérico "Baloncesto".
 */
function cityCandidates(side, league) {
  if (!league) return [];
  const key = norm(side);
  const words = '[a-z0-9]+(?:\\s+[a-z0-9]+){0,2}';
  // Solo la forma traducida "Apodo de Ciudad": "Ciudad Apodo" puede ser otro equipo real ("Dallas Wings")
  const m = key.match(new RegExp(`^${ART_NICK}${words}\\s+(?:de|del|of)\\s+${ART}(.+)$`));
  if (!m) return [];
  const hit = CITY_TEAMS[`${league}|${m[1]}`];
  return hit && hit.length === 1 ? hit : [];
}

/** Equipos de EE. UU. que encajan con un lado del enfrentamiento: [{ league, name }]. */
function usCandidates(side) {
  const key = norm(side);
  if (!key) return [];
  return US_PATTERNS.filter(p => p.re.test(key));
}

function leagueHint(ctx) {
  const t = norm(`${ctx?.competition || ''} ${ctx?.sport || ''}`);
  if (/\b(nba|basket|basketball|baloncesto|basquet)\b/.test(t)) return 'nba';
  if (/\b(nfl|football americano|futbol americano|american football|football)\b/.test(t)) return 'nfl';
  return '';
}

function strictLeagueHint(ctx) {
  const t = norm(ctx?.competition || '');
  if (/\bnba\b/.test(t)) return 'nba';
  if (/\bnfl\b/.test(t)) return 'nfl';
  return '';
}

/** Separa decoraciones finales tipo "(NBA)" o "[HD]" para comparar solo el nombre. */
function splitDecoration(side) {
  const m = String(side).match(/^(.*?)(\s*[([{].*)$/);
  return m && m[1].trim() ? [m[1].trim(), m[2]] : [String(side).trim(), ''];
}

function pickUs(cands, league) {
  if (!cands.length) return null;
  if (cands.length === 1) return cands[0];
  if (league) {
    const hit = cands.filter(c => c.league === league);
    if (hit.length === 1) return hit[0];
  }
  return null; // ambiguo (p. ej. "Halcones de Atlanta" sin saber si es NBA o NFL): no se toca
}

function splitVersus(title) {
  const t = String(title || '');
  let m = t.match(/^(.*?)(\s+(?:vs\.?|v)\s+)(.*)$/i);
  if (m) return [m[1], m[2], m[3]];
  m = t.match(/^(.*?)(\s+[-–]\s+)(.*)$/);
  if (m && !/\s[-–]\s/.test(m[3])) return [m[1], m[2], m[3]];
  return null;
}

/**
 * Devuelve el título con los equipos normalizados:
 *  - Ligas de EE. UU. (NBA, NFL) traducidas literalmente → nombre oficial en inglés.
 *  - Equipos españoles en inglés → castellano.
 *  - Cualquier otro nombre se deja tal cual.
 * @param {string} title  "Indiana Pacers vs Calor de Miami"
 * @param {{competition?: string, sport?: string}} ctx  ayuda a resolver nombres ambiguos
 */
export function normalizeEventTitle(title, ctx = {}) {
  const raw = String(title || '');
  const parts = splitVersus(raw);
  if (!parts) return raw;
  const [a, sep, b] = parts;
  const [nameA, decoA] = splitDecoration(a);
  const [nameB, decoB] = splitDecoration(b);

  // EE. UU.: si un lado se resuelve sin dudas, su liga ayuda a resolver el otro
  const candA = usCandidates(nameA);
  const candB = usCandidates(nameB);
  let league = leagueHint(ctx);
  // Liga segura para el último recurso por ciudad: competición NBA/NFL explícita o el otro equipo reconocido
  let strictLeague = strictLeagueHint(ctx);
  if (!league) {
    const shared = candA.map(c => c.league).filter(l => candB.some(c => c.league === l));
    if (shared.length === 1 || new Set(shared).size === 1) league = shared[0] || '';
    else if (candA.length === 1) league = candA[0].league;
    else if (candB.length === 1) league = candB[0].league;
  }

  if (!strictLeague) {
    const a = pickUs(candA, league);
    const b = pickUs(candB, league);
    strictLeague = (a && !candB.length && a.league) || (b && !candA.length && b.league) || '';
  }

  const fix = (name, cands) => {
    const us = pickUs(cands, league) || (cands.length ? null : pickUs(cityCandidates(name, strictLeague), strictLeague));
    if (us) return us.name;
    return spanishTeam(name) || name;
  };

  const outA = fix(nameA, candA);
  const outB = fix(nameB, candB);
  if (outA === nameA && outB === nameB) return raw;
  return `${outA}${decoA}${sep}${outB}${decoB}`;
}

/** Aplica normalizeEventTitle a una lista de eventos (devuelve copias solo si algo cambia). */
export function normalizeEventTitles(events) {
  if (!Array.isArray(events)) return events;
  return events.map(ev => {
    if (!ev || !ev.title) return ev;
    const title = normalizeEventTitle(ev.title, ev);
    return title === ev.title ? ev : { ...ev, title };
  });
}
