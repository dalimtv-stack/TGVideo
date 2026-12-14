// src/sports/guideParsers.js
// Lectores de guías de TV deportivas ("Fuentes Guía TV"). Módulo puro: sin DOM ni red.
// Cada lector recibe el HTML de la web y devuelve eventos { title, startMs, competition, sport }
// con la hora de inicio como instante absoluto (milisegundos UTC). La conversión a la hora del
// dispositivo y el ajuste horario manual se hacen en guideSources.js.
//
// Webs con lector propio (comprobadas en diciembre de 2026):
//  · futbolenlatv.es  → filas <tr> con hora (España) y ficha schema.org/Event (startDate en UTC sin "Z").
//  · marca.com        → lista "dailyevent" con hora de España; la página va en ISO-8859-15.
//  · wheresthematch   → filas con <time datetime="...Z"> (UTC exacto); nombres en inglés.
//  · ESPN (site.api.espn.com) → JSON público de calendarios (UTC exacto, CORS abierto): fútbol de
//    todo el mundo (MLS, Saudí, Turquía, Grecia, Argentina, Colombia, Honduras…), NBA, NFL, NHL, MLB.
// Cualquier otra web: fichas schema.org Event (JSON-LD o microdatos) si las tiene.

const MONTHS_ES = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8,
  septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ntilde: 'ñ', Ntilde: 'Ñ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', uuml: 'ü',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Uuml: 'Ü',
  ccedil: 'ç', Ccedil: 'Ç', ordf: 'ª', ordm: 'º', iexcl: '¡', iquest: '¿', middot: '·', ndash: '–', mdash: '—',
};

export const GUIDE_TYPE_LABELS = {
  futbolenlatv: 'Fútbol en la TV',
  marca: 'Marca',
  wheresthematch: "Where's the Match",
  telegraph: 'Telegra.ph (La Flotilla)',
  espn: 'ESPN (internacional)',
  zico: 'ZicoTV (API con enlaces)',
  auto: 'Genérica (schema.org)',
};

/** Tipo de lector según la dirección de la web. */
export function detectGuideType(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return 'auto'; }
  if (host.includes('futbolenlatv')) return 'futbolenlatv';
  if (host.endsWith('marca.com')) return 'marca';
  if (host.includes('wheresthematch')) return 'wheresthematch';
  if (host.endsWith('telegra.ph')) return 'telegraph';
  // ZicoTV: su web se monta con JavaScript; se lee su API pública (zicoApi.js)
  if (/(^|\.)zicotv(hd)?\.[a-z]{2,}$/.test(host)) return 'zico';
  if (host === 'site.api.espn.com' || host === 'site.web.api.espn.com') return 'espn';
  return 'auto';
}

export function decodeEntities(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => (n in NAMED_ENTITIES ? NAMED_ENTITIES[n] : m));
}

function safeChar(code) {
  try { return String.fromCodePoint(code); } catch (_) { return ''; }
}

/** Texto plano de un trozo de HTML. */
export function htmlText(html) {
  return decodeEntities(String(html ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function attr(html, re) {
  const m = String(html || '').match(re);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

/** Desfase (ms) de una zona horaria IANA en un instante dado. */
function tzOffsetMs(utcMs, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(utcMs));
    const get = t => Number(parts.find(p => p.type === t)?.value || 0);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    return asUtc - utcMs;
  } catch (_) {
    return 0;
  }
}

/** Instante UTC de una fecha y hora "de pared" en una zona horaria (p. ej. Europe/Madrid). */
export function zonedTimeToUtcMs(y, mo, d, h, mi, timeZone = 'Europe/Madrid') {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ms = guess - tzOffsetMs(guess, timeZone);
  const second = guess - tzOffsetMs(ms, timeZone);
  if (second !== ms) ms = second;
  return ms;
}

/** ISO 8601. Sin zona: se interpreta según `naive` ('utc' o 'local'). */
export function parseIsoDate(iso, naive = 'local') {
  const s = String(iso || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return NaN;
  const [, y, mo, d, h = '0', mi = '0', se = '0', zone] = m;
  if (zone) return Date.parse(s.replace(' ', 'T'));
  if (naive === 'utc') return Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  return new Date(+y, +mo - 1, +d, +h, +mi, +se).getTime();
}

/** "A - B" / "A v B" → "A vs B" (así casan con matchEventTeams). */
export function versusTitle(home, away) {
  const a = String(home || '').trim();
  const b = String(away || '').trim();
  if (a && b) return `${a} vs ${b}`;
  return a || b;
}

function dashToVs(title) {
  const t = String(title || '').trim();
  if (/\bvs?\.?\b|🆚/i.test(t)) return t.replace(/\s+v\s+/i, ' vs ');
  const parts = t.split(/\s+[-–]\s+/);
  return parts.length === 2 ? versusTitle(parts[0], parts[1]) : t;
}

function cap(s) {
  const t = String(s || '').replace(/[-_]+/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

// ---------------------------------------------------------------------------
// futbolenlatv.es
// ---------------------------------------------------------------------------
function parseFutbolEnLaTv(html) {
  const out = [];
  let day = null;
  const chunks = String(html).split(/<tr\b/i).slice(1);
  for (const raw of chunks) {
    const row = raw.split(/<\/tr>/i)[0];
    const head = row.match(/colspan="\d+"[^>]*>[^<]*?(\d{2})\/(\d{2})\/(\d{4})/i);
    if (head) { day = { d: +head[1], mo: +head[2], y: +head[3] }; continue; }
    const hora = row.match(/class="hora[^"]*"[^>]*>\s*(\d{1,2}):(\d{2})/i);
    if (!hora) continue;

    const local = attr(row, /class="local"[\s\S]*?<span[^>]*title="([^"]*)"/i);
    const away = attr(row, /class="visitante"[\s\S]*?<span[^>]*title="([^"]*)"/i);
    const detalles = (row.match(/class="detalles[\s\S]*?<\/td>/i) || [''])[0];
    const league = attr(detalles, /<label[^>]*title="([^"]*)"/i);
    const stage = attr(detalles, /ajusteDoslineas[\s\S]*?<\/label>[\s\S]*?<span[^>]*title="([^"]*)"/i)
      || attr(detalles, /ajusteDoslineas[^>]*>\s*<span[^>]*title="([^"]*)"/i);
    const sportSlug = attr(detalles, /href="\/deporte\/([a-z0-9-]+)/i);
    const sport = attr(detalles, /contenedorImgCompeticion[\s\S]*?<img[^>]*\balt="([^"]+)"/i) || cap(sportSlug) || 'Fútbol';

    let startMs = NaN;
    const iso = attr(row, /itemprop="startDate"[^>]*content="([^"]+)"/i);
    if (iso) startMs = parseIsoDate(iso, 'utc'); // la web publica startDate en UTC sin "Z"
    if (isNaN(startMs) && day) startMs = zonedTimeToUtcMs(day.y, day.mo, day.d, +hora[1], +hora[2], 'Europe/Madrid');
    if (isNaN(startMs)) continue;

    const title = versusTitle(local, away) || stage || league;
    if (!title) continue;
    const competition = [league, local || away ? stage : ''].filter(Boolean).join(' · ');
    out.push({ title, startMs, competition: competition === title ? league : competition, sport });
  }
  return out;
}

// ---------------------------------------------------------------------------
// marca.com/programacion-tv.html
// ---------------------------------------------------------------------------
const MARCA_LEAGUE_SPORT = {
  NFL: 'Fútbol americano', NBA: 'Baloncesto', ACB: 'Baloncesto', EUROLIGA: 'Baloncesto', EUROCUP: 'Baloncesto',
  NHL: 'Hockey hielo', MLB: 'Béisbol', F1: 'Motor', 'FÓRMULA 1': 'Motor', MOTOGP: 'Motor', ATP: 'Tenis', WTA: 'Tenis',
};

function parseMarca(html) {
  const out = [];
  let day = null;
  const re = /title-section-widget"[^>]*>([\s\S]*?)<\/span>|<li class="dailyevent"[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = re.exec(String(html)))) {
    if (m[1] != null) {
      const txt = htmlText(m[1]).toLowerCase();
      const dm = txt.match(/(\d{1,2})\s+de\s+([a-záéíóú]+)\s+de\s+(\d{4})/i);
      if (dm && MONTHS_ES[dm[2]]) day = { d: +dm[1], mo: MONTHS_ES[dm[2]], y: +dm[3] };
      continue;
    }
    const li = m[2];
    const hour = li.match(/class="dailyhour"[^>]*>\s*(\d{1,2}):(\d{2})/i);
    if (!hour || !day) continue;
    const league = htmlText((li.match(/class="dailyday"[^>]*>([\s\S]*?)<\/span>/i) || [])[1]);
    const stage = htmlText((li.match(/class="dailycompetition"[^>]*>([\s\S]*?)<\/span>/i) || [])[1]);
    const teams = htmlText((li.match(/class="dailyteams"[^>]*>([\s\S]*?)<\/h4>/i) || [])[1]);
    // "dailyday" es el deporte (Fútbol, Padel…) o una liga (NFL, NBA…); el icono no siempre acierta
    // (la NFL lleva el de rugby), así que manda el texto.
    const sport = MARCA_LEAGUE_SPORT[league.toUpperCase()] || league || cap(attr(li, /class="icon-(?!pantalla)([a-z0-9-]+)"/i));
    const title = dashToVs(teams) || stage || league;
    if (!title) continue;
    out.push({
      title,
      startMs: zonedTimeToUtcMs(day.y, day.mo, day.d, +hour[1], +hour[2], 'Europe/Madrid'),
      competition: [league !== sport ? league : '', stage].filter(Boolean).join(' · '),
      sport,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// wheresthematch.com
// ---------------------------------------------------------------------------
function parseWheresTheMatch(html) {
  const out = [];
  const chunks = String(html).split(/<tr\b/i).slice(1);
  for (const raw of chunks) {
    const row = raw.split(/<\/tr>/i)[0];
    const iso = attr(row, /<time[^>]*datetime="([^"]+)"/i);
    const fx = (row.match(/class="fixture-details"[^>]*>([\s\S]*?)<\/td>/i) || [])[1];
    if (!iso || !fx) continue;
    const startMs = parseIsoDate(iso, 'utc');
    if (isNaN(startMs)) continue;
    // Partidos: <span class="fixture">Equipo <em>v</em> Equipo</span>; resto de eventos: <strong>
    const fixture = (fx.match(/class="fixture"[^>]*>([\s\S]*?)<\/span>\s*<span class="fixture-comp/i) || [])[1];
    const main = htmlText(fixture || (fx.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i) || [])[1]).replace(/\s+/g, ' ');
    const extra = htmlText((fx.match(/class="event-text"[^>]*>([\s\S]*?)<\/span>/i) || [])[1]);
    const comp = htmlText((row.match(/class="competition-name"[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i) || [])[1]);
    const sport = cap(attr(row, /images\/sports\/([a-z0-9-]+)\.(?:gif|png|svg|webp)/i));
    let title;
    if (/\s(?:v|vs)\.?\s/i.test(main)) title = dashToVs(main);
    else if (/\s(?:v|vs)\.?\s/i.test(extra)) title = dashToVs(extra);
    else title = [main, extra].filter(Boolean).join(' · ');
    if (!title) continue;
    const competition = /\s(?:v|vs)\.?\s/i.test(main) ? [comp, extra].filter(Boolean).join(' · ') : comp;
    out.push({ title, startMs, competition, sport });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Genérico: schema.org Event (JSON-LD y microdatos)
// ---------------------------------------------------------------------------
function isEventType(t) {
  const list = Array.isArray(t) ? t : [t];
  return list.some(x => /event$/i.test(String(x || '')));
}

function parseSchemaOrg(html) {
  const out = [];
  const src = String(html);
  const blocks = src.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || [];
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) { node.forEach(n => walk(n, depth + 1)); return; }
    if (isEventType(node['@type']) && node.startDate && node.name) {
      const startMs = parseIsoDate(node.startDate, 'local');
      if (!isNaN(startMs)) {
        const home = node.homeTeam?.name;
        const away = node.awayTeam?.name;
        out.push({
          title: home && away ? versusTitle(home, away) : dashToVs(decodeEntities(node.name)),
          startMs,
          competition: decodeEntities(node.superEvent?.name || node.organizer?.name || ''),
          sport: decodeEntities(typeof node.sport === 'string' ? node.sport : ''),
        });
      }
    }
    for (const k of Object.keys(node)) if (typeof node[k] === 'object') walk(node[k], depth + 1);
  };
  for (const b of blocks) {
    const json = b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    try { walk(JSON.parse(json)); } catch (_) {}
  }
  const re = /itemtype="https?:\/\/schema\.org\/(?:Sports)?Event"/gi;
  let m;
  while ((m = re.exec(src))) {
    const piece = src.slice(m.index, m.index + 1500);
    const name = attr(piece, /itemprop="name"[^>]*content="([^"]+)"/i);
    const iso = attr(piece, /itemprop="startDate"[^>]*content="([^"]+)"/i) || attr(piece, /itemprop="startDate"[^>]*datetime="([^"]+)"/i);
    const startMs = parseIsoDate(iso, 'local');
    if (name && !isNaN(startMs)) out.push({ title: dashToVs(name), startMs, competition: '', sport: '' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// ESPN: JSON de /apis/site/v2/sports/{deporte}/{liga}/scoreboard
// ---------------------------------------------------------------------------
const ESPN_SPORTS_ES = {
  soccer: 'Fútbol', basketball: 'Baloncesto', football: 'Fútbol americano',
  hockey: 'Hockey hielo', baseball: 'Béisbol',
};

/** Eventos de una respuesta "scoreboard" de ESPN. sportKey: primer tramo de la ruta (soccer, basketball…). */
export function parseEspnScoreboard(json, sportKey = '') {
  const out = [];
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  if (!data || !Array.isArray(data.events)) return out;
  const leagueName = (Array.isArray(data.leagues) && data.leagues.length === 1)
    ? (data.leagues[0].abbreviation && data.leagues[0].abbreviation.length <= 5 ? data.leagues[0].abbreviation : data.leagues[0].name) || ''
    : '';
  for (const ev of data.events) {
    const comp = Array.isArray(ev?.competitions) ? ev.competitions[0] : null;
    const iso = comp?.startDate || comp?.date || ev?.date;
    const startMs = parseIsoDate(String(iso || ''), 'utc');
    if (!Number.isFinite(startMs)) continue;
    const state = ev?.status?.type?.name || comp?.status?.type?.name || '';
    if (/POSTPONED|CANCELED|CANCELLED/i.test(state)) continue;
    const teams = Array.isArray(comp?.competitors) ? comp.competitors : [];
    const home = teams.find(t => t.homeAway === 'home') || teams[0];
    const away = teams.find(t => t.homeAway === 'away') || teams[1];
    const name = t => t?.team?.displayName || t?.team?.name || t?.athlete?.displayName || '';
    const title = home && away && name(home) && name(away)
      ? versusTitle(name(home), name(away))
      : String(ev?.name || '').replace(/\s+at\s+/i, ' vs ').trim();
    if (!title) continue;
    out.push({
      title,
      startMs,
      competition: String(comp?.altGameNote || leagueName || '').trim(),
      sport: ESPN_SPORTS_ES[sportKey] || '',
    });
  }
  return out;
}

/** Lee una guía. Si el lector propio no encuentra nada, prueba el genérico. */
export function parseGuideHtml(html, type = 'auto') {
  if (!html) return [];
  let list = [];
  try {
    if (type === 'futbolenlatv') list = parseFutbolEnLaTv(html);
    else if (type === 'marca') list = parseMarca(html);
    else if (type === 'wheresthematch') list = parseWheresTheMatch(html);
  } catch (e) {
    console.warn('[guía TV] Error leyendo la guía', type, e);
  }
  if (!list.length) list = parseSchemaOrg(html);
  return list.filter(ev => ev.title && Number.isFinite(ev.startMs));
}
