// src/sports/telegraphAgenda.js
// Lector y parser de la agenda deportiva diaria de Telegra.ph (La Flotilla).
//
// La página de un día se publica normalmente LA VÍSPERA, así que su dirección lleva la fecha de
// publicación y no la del día de los partidos: la agenda del viernes 4/12 está en
// https://telegra.ph/Agenda-deportiva-la-flotilla-12-03. Por eso se prueban varias direcciones
// (día anterior, mismo día, sufijos -2) y se elige la página cuya cabecera "📅 VIERNES 4 DE DICIEMBRE"
// coincide con el día pedido.
//
// Formato actual de la página (una línea por párrafo):
//   🏀 NBA                       ← deporte / competición
//   🕜 01:30                     ← hora sola
//   Miami Heat vs Washington Wizards
//   📺 Acestream                 ← etiqueta (se ignora)
//   acestream://76afa0fa…        ← uno o varios enlaces
//   ━━━━━━━━━━━━━━━━━━          ← separador
// También admite el formato antiguo en una línea: "21:00 | Equipo A vs Equipo B".
//
// Extrae horas, competiciones, partidos y enlaces acestream:// y web. Sus eventos completan
// (hora, competición, AceStream) los mensajes de canales de Telegram y, si no casan con ninguno,
// se muestran como eventos propios (ver eventsSources.js).

import { fetchPageHtml } from './webExtractor.js';
import { cleanEventText, isMatchLine, extractLinksFromLine } from './eventsParser.js';

const DEFAULT_BASE = 'Agenda-deportiva-la-flotilla';
// Hora al principio de la línea (tras quitar emojis como 🕜): "01:30", "21.00h", "9:15 | Título"
const LEAD_TIME_RE = /^([01]?\d|2[0-3])\s?[:.hH]\s?([0-5]\d)(?!\d)\s*(?:h\b|hrs?\b)?\s*(?:[|\-–—:]\s*)?(.*)$/i;
const SPORT_PREFIX_RE = /^(?:⚽|🏀|🏊|🎾|🥊|🏎|🏍|⛳|🏈|🏉|🤾|🏐|🚴|🏒|🏓|🏸|⚾|🥋|🤼|🏇|🎯|🏌|⛷|🏂|🤸|🏃|🚣|🏋|🎱|🛹|🏁|🥅|🏑|🤽|🛼|♟|🎮|🏆)/u;
const SEPARATOR_RE = /^[\s━═─—–\-_*~·•=]{4,}$/u;
const SKIP_LINE_RE = /FIN DE LA JORNADA|AGENDA DEPORTIVA/i;
const LABEL_LINE_RE = /^(?:📺|📡|🔗|👉|➡️?)\s*\S*\s*$/u;
const MONTHS = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
  julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};
const EMOJI_CLEAN_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu;

const CACHE_TTL_MS = 10 * 60 * 1000;
let cachedAgenda = { key: '', at: 0, events: [] };

function pad2(n) {
  return String(n).padStart(2, '0');
}

function slugDate(d) {
  return { mm: pad2(d.getMonth() + 1), dd: pad2(d.getDate()) };
}

/**
 * Direcciones candidatas para la agenda del día `date`, por orden de preferencia.
 * La víspera va primero porque es donde se suele publicar.
 */
export function getTelegraphSlugsForDate(date = new Date(), base = DEFAULT_BASE) {
  const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
  const prev = new Date(d.getTime());
  prev.setDate(prev.getDate() - 1);
  const a = slugDate(d);
  const p = slugDate(prev);
  const list = [
    `${base}-${p.mm}-${p.dd}`,
    `${base}-${a.mm}-${a.dd}`,
    `${base}-${p.mm}-${p.dd}-2`,
    `${base}-${a.mm}-${a.dd}-2`,
    `${base}-${a.dd}-${a.mm}`,
    `${base}-${p.dd}-${p.mm}`,
  ];
  return [...new Set(list)];
}

/** Lee "📅 VIERNES 4 DE DICIEMBRE DE 2026" → { day: 4, month: 12, year: 2026 }. */
export function parseAgendaDate(line) {
  const s = String(line || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const m = s.match(/(\d{1,2})\s+de\s+([a-z]+)(?:\s+(?:de|del)\s+(\d{4}))?/);
  if (!m || !MONTHS[m[2]]) return null;
  return { day: Number(m[1]), month: MONTHS[m[2]], year: m[3] ? Number(m[3]) : null };
}

// Nombres de países en inglés → español (las guías británicas y algunas españolas los traen en inglés)
const COUNTRY_EN_ES = {
  'south africa': 'sudafrica', 'saudi arabia': 'arabia saudi', 'south korea': 'corea sur', 'korea republic': 'corea sur',
  'north korea': 'corea norte', 'new zealand': 'nueva zelanda', 'ivory coast': 'costa marfil', "cote d'ivoire": 'costa marfil',
  'united states': 'estados unidos', 'czech republic': 'chequia', 'northern ireland': 'irlanda norte',
  'faroe islands': 'islas feroe', 'north macedonia': 'macedonia norte', 'cape verde': 'cabo verde',
  japan: 'japon', france: 'francia', italy: 'italia', brazil: 'brasil', spain: 'espana', germany: 'alemania',
  england: 'inglaterra', netherlands: 'holanda', holland: 'holanda', morocco: 'marruecos', croatia: 'croacia',
  belgium: 'belgica', switzerland: 'suiza', sweden: 'suecia', norway: 'noruega', denmark: 'dinamarca',
  poland: 'polonia', turkey: 'turquia', turkiye: 'turquia', greece: 'grecia', egypt: 'egipto', scotland: 'escocia',
  wales: 'gales', ireland: 'irlanda', czechia: 'chequia', hungary: 'hungria', romania: 'rumania', ukraine: 'ucrania',
  russia: 'rusia', peru: 'peru', canada: 'canada', qatar: 'catar', tunisia: 'tunez', algeria: 'argelia',
  cameroon: 'camerun', usa: 'estados unidos', iran: 'iran', iraq: 'irak', jordan: 'jordania', mexico: 'mexico',
  slovakia: 'eslovaquia', slovenia: 'eslovenia', serbia: 'serbia', finland: 'finlandia', iceland: 'islandia',
  lithuania: 'lituania', latvia: 'letonia', estonia: 'estonia', china: 'china', india: 'india',
  'nueva zelandia': 'nueva zelanda', eeuu: 'estados unidos', 'ee uu': 'estados unidos',
};
// Filiales y equipos con dos nombres habituales (ya sin tildes ni signos)
const TEAM_ALIASES = [
  [/\batletico madrileno\b/g, 'atletico madrid b'],
  [/\breal madrid castilla\b/g, 'real madrid b'],
  [/\bbarcelona atletic\b|\bbarca atletic\b/g, 'barcelona b'],
  [/\bbilbao athletic\b/g, 'athletic b'],
  [/\bsevilla atletico\b/g, 'sevilla b'],
  [/\bchivas guadalajara\b|\bchivas\b/g, 'guadalajara'],
  // Nombres en español o siglas de clubes europeos («Virtus Bolonia vs Asvel» = «Bologna - Lyon-Villeurbanne»)
  [/\bbolonia\b/g, 'bologna'],
  [/\bnapoles\b/g, 'napoli'],
  [/\bmunchen\b|\bmuenchen\b/g, 'munich'],
  [/\basvel\b/g, 'lyon villeurbanne'],
];
const STOP_TOKENS = new Set(['de', 'la', 'del', 'los', 'las', 'el', 'y', 'en', 'the', 'of', 'al']);
// Siglas de club que no distinguen a nadie (FS, BC, CB, FK…)
const ABBREV_RE = /\b(cf|fc|sc|cd|rcd|ud|ad|sd|vfl|rb|ac|afc|at|atl|atletico|ind|fs|fsf|bc|cb|cp|ch|cff|fk|sk|bk|sv|us|ss|cs|club)\b/g;
// Rivales de la misma ciudad: «United» y «City» no son intercambiables
const CITY_SIDE = ['united', 'city'];
// Palabras que comparten muchos equipos: solo cuentan si el nombre no tiene otra cosa
const GENERIC_TOKENS = new Set(['united', 'city', 'calcio', 'town', 'real', 'deportivo', 'sporting', 'athletic', 'women', 'femenino', 'feminas', 'fem', 'basket', 'baloncesto']);
// Categorías juveniles: si un nombre las lleva, el otro también (Academy/Juvenil ≠ primer equipo)
const YOUTH_RE = /\b(academy|juvenil|youth|u19|sub 19|primavera)\b/;
const COUNTRY_RE = new RegExp(`\\b(${Object.keys(COUNTRY_EN_ES).sort((x, y) => y.length - x.length).map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'g');

function normalizeTeam(name) {
  let s = String(name || '').toLowerCase();
  s = s.replace(EMOJI_CLEAN_RE, ' ');
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g');
  // Siglas con puntos: «B.C.», «F.C.» → «bc», «fc». Antes «B.C.» dejaba una «b» suelta que se
  // tomaba por filial y «Hapoel Tel Aviv B.C.» no casaba con «Hapoel Tel-Aviv».
  s = s.replace(/\b[a-z](?:\.[a-z])+\.?(?![a-z])/g, (m) => m.replace(/\./g, ''));
  // Categorías de edad: "Sub-17", "U17s", "U-21" → fuera (el país o el club es lo que distingue)
  s = s.replace(/\b(?:sub|u)[\s-]?\d{2}s?\b/g, ' ');
  s = s.replace(/[^a-z0-9']+/g, ' ').replace(/'/g, '');
  s = s.replace(COUNTRY_RE, (m) => COUNTRY_EN_ES[m] || m);
  for (const [re, to] of TEAM_ALIASES) s = s.replace(re, to);
  s = s.replace(/\butd\b/g, 'united');
  const youth = YOUTH_RE.test(s);
  s = s.replace(/\b(?:academy|juvenil|youth|u19|primavera)\b/g, ' ');
  s = s.replace(ABBREV_RE, ' ');
  const citySide = CITY_SIDE.find(w => new RegExp(`\\b${w}\\b`).test(s)) || '';
  let tokens = s.split(/\s+/).filter(w => w.length > 1 && !STOP_TOKENS.has(w));
  const specific = tokens.filter(w => !GENERIC_TOKENS.has(w));
  if (specific.length) tokens = specific;
  // La "b" del filial se conserva aparte: un filial no debe casar con el primer equipo
  const out = new Set(tokens);
  if (/\bb\b/.test(s)) out.reserve = true;
  if (youth) out.youth = true;
  out.citySide = citySide;
  return out;
}

// Dos palabras equivalen si son iguales, si una empieza por la otra (≥5 letras: "madrid"/"madrileno")
// o si solo difieren en una letra (≥6 letras: "clipers"/"clippers").
function sameToken(a, b) {
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = short === a ? b : a;
  if (short.length >= 5 && long.startsWith(short)) return true;
  if (short.length < 6 || long.length - short.length > 1) return false;
  let i = 0, j = 0, diff = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (short.length === long.length) { i++; j++; } else { j++; }
  }
  return diff + (long.length - j) + (short.length - i) <= 1;
}

// Separa "A vs B", "A 🆚 B", "A v B" o, si no hay ninguno, "A - B" (formato de las guías de TV).
function splitTeams(title) {
  const t = String(title || '');
  let parts = t.split(/🆚|\bvs\.?\b|\bv\.?s\.?\b/i);
  if (parts.length < 2) parts = t.split(/\s+v\s+/i);
  if (parts.length < 2) {
    let dash = t.split(/\s+[-–]\s+/);
    // Guion pegado a un lado («Antequera -Villarreal CF»); sin espacios a ningún lado es parte del
    // nombre («Lyon-Villeurbanne», «Tel-Aviv») y no separa equipos.
    if (dash.length !== 2) dash = t.split(/\s+[-–](?=\S)|(?<=\S)[-–]\s+/);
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
    if (Boolean(set1.reserve) !== Boolean(set2.reserve) || Boolean(set1.youth) !== Boolean(set2.youth)) return false;
    if (set1.citySide && set2.citySide && set1.citySide !== set2.citySide) return false;
    for (const item of set1) {
      for (const other of set2) if (sameToken(item, other)) return true;
    }
    return false;
  };

  if (hasIntersection(t1A, t1B) && hasIntersection(t2A, t2B)) return true;
  return hasIntersection(t1A, t2B) && hasIntersection(t2A, t1B);
}

// Parecido "flojo" entre dos palabras (solo para el lado débil de matchEventTeamsLoose): mismas
// 3 primeras letras y ambas de 4 o más ("qadisiya"/"qadsiah", "amed"/"amedspor", "corum"/"corumspor").
function looseToken(a, b) {
  if (sameToken(a, b)) return true;
  if (a.length < 4 || b.length < 4 || /^\d/.test(a) || /^\d/.test(b)) return false;
  return a.slice(0, 3) === b.slice(0, 3);
}

/**
 * Como matchEventTeams, pero si un equipo coincide del todo basta con que el otro se parezca
 * (transliteraciones distintas: "Al Qadisiya" / "Al Qadsiah", "Amedspor" / "Amed SFK").
 * Solo se usa para tomar la hora de una guía cuando no hay ninguna coincidencia exacta; nunca para
 * fusionar eventos de los canales.
 */
export function matchEventTeamsLoose(titleA, titleB) {
  if (matchEventTeams(titleA, titleB)) return true;
  const partsA = splitTeams(titleA);
  const partsB = splitTeams(titleB);
  if (partsA.length !== 2 || partsB.length !== 2) return false;
  const [a1, a2] = partsA.map(normalizeTeam);
  const [b1, b2] = partsB.map(normalizeTeam);
  const flagsOk = (x, y) => Boolean(x.reserve) === Boolean(y.reserve) && Boolean(x.youth) === Boolean(y.youth)
    && !(x.citySide && y.citySide && x.citySide !== y.citySide);
  const strong = (x, y) => {
    if (!flagsOk(x, y)) return false;
    for (const i of x) for (const j of y) if (sameToken(i, j)) return true;
    return false;
  };
  const weak = (x, y) => {
    if (!flagsOk(x, y) || !x.size || !y.size) return false;
    for (const i of x) for (const j of y) if (looseToken(i, j)) return true;
    return false;
  };
  const pair = (x1, x2, y1, y2) => (strong(x1, y1) && weak(x2, y2)) || (weak(x1, y1) && strong(x2, y2));
  return pair(a1, a2, b1, b2) || pair(a1, a2, b2, b1);
}

/** Convierte los nodos JSON de la API de Telegraph en líneas de texto (con los href de los enlaces). */
function nodesToLines(nodes) {
  const parts = [];
  const walk = (node) => {
    if (!node) return;
    if (typeof node === 'string') { parts.push(node); return; }
    const tag = node.tag;
    const isBlock = ['p', 'h3', 'h4', 'header', 'figure', 'div', 'li', 'blockquote', 'aside', 'pre'].includes(tag);
    if (isBlock) parts.push('\n');
    if (tag === 'br') parts.push('\n');
    const before = parts.length;
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
    // Enlace con texto ("Ver aquí") cuyo destino real está solo en el href
    const href = node.attrs?.href;
    if (tag === 'a' && typeof href === 'string' && /^(?:https?|acestream):\/\//i.test(href)) {
      const inner = parts.slice(before).join('');
      if (!inner.includes(href)) parts.push(` ${href} `);
    }
    if (isBlock) parts.push('\n');
  };
  for (const node of nodes) walk(node);
  return parts.join('').split(/\r?\n/);
}

/** Título y competición a partir de las líneas de texto que siguen a la hora. */
function finishTitle(ev) {
  const parts = ev.titleParts.filter(Boolean);
  const match = parts.find(p => isMatchLine(p));
  if (match) {
    ev.title = cleanEventText(match);
    const rest = parts.filter(p => p !== match).join(' · ');
    if (rest) ev.competition = ev.competition ? `${ev.competition} · ${rest}` : rest;
  } else {
    ev.title = parts.join(' · ') || ev.competition || 'Evento';
  }
  delete ev.titleParts;
  return ev;
}

/**
 * Parsea nodos JSON de la API de Telegraph o un texto completo con saltos de línea.
 * Devuelve un array de eventos con la propiedad extra `pageDate` ({ day, month, year } o null).
 */
export function parseTelegraphContent(nodesOrText) {
  let lines = [];
  if (typeof nodesOrText === 'string') lines = nodesOrText.split(/\r?\n/);
  else if (Array.isArray(nodesOrText)) lines = nodesToLines(nodesOrText);
  lines = lines.map(l => l.trim()).filter(Boolean);

  const events = [];
  let pageDate = null;
  let curSport = '';
  let curComp = '';
  let curEv = null;

  const push = () => {
    if (curEv && curEv.links.length) events.push(finishTitle(curEv));
    curEv = null;
  };

  for (const line of lines) {
    if (SEPARATOR_RE.test(line)) { push(); continue; }
    if (line.startsWith('📅') || (!pageDate && /^\W*(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\b/i.test(line))) {
      const d = parseAgendaDate(line);
      if (d && !pageDate) pageDate = d;
      if (line.startsWith('📅')) continue;
    }
    if (SKIP_LINE_RE.test(line)) continue;

    const links = extractLinksFromLine(line);
    const textPart = cleanEventText(line.replace(/\b(?:https?|acestream):\/\/[^\s<>"'`]+/gi, ' ').replace(/\b[a-f0-9]{40}\b/gi, ' '));

    // Deporte / competición: abre un bloque nuevo
    if (!links.length && SPORT_PREFIX_RE.test(line)) {
      push();
      if (line.startsWith('🏆')) curComp = textPart;
      else { curSport = textPart; curComp = textPart; }
      continue;
    }

    const timeMatch = textPart && textPart.length <= 160 ? textPart.match(LEAD_TIME_RE) : null;
    if (timeMatch) {
      push();
      const h = Number(timeMatch[1]);
      const m = Number(timeMatch[2]);
      const rest = cleanEventText(timeMatch[3] || '');
      curEv = {
        time: `${pad2(h)}:${pad2(m)}`,
        minutes: h * 60 + m,
        titleParts: rest ? [rest] : [],
        title: '',
        sport: curSport,
        competition: curComp,
        links: [...links],
      };
      continue;
    }

    if (links.length) {
      if (curEv) curEv.links.push(...links);
      continue;
    }

    // Etiquetas tipo "📺 Acestream": no son título
    if (LABEL_LINE_RE.test(line) || /^acestream$/i.test(textPart)) continue;

    // Texto tras la hora y antes de los enlaces: partido, prueba o sesión
    if (curEv && !curEv.links.length && textPart) curEv.titleParts.push(textPart);
  }
  push();

  for (const ev of events) ev.links = [...new Set(ev.links)];
  Object.defineProperty(events, 'pageDate', { value: pageDate, enumerable: false });
  return events;
}

export function parseTelegraphHtml(html) {
  if (!html) return [];
  const articleMatch = String(html).match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  const content = articleMatch ? articleMatch[1] : html;
  const text = content
    // El destino de los enlaces <a href="acestream://…">texto</a> se conserva como texto
    .replace(/<a\b[^>]*href=["']((?:https?|acestream):\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => (inner.includes(href) ? inner : `${inner} ${href}`))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h3|h4|li|div|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ');
  return parseTelegraphContent(text);
}

async function fetchTelegraphPage(slug) {
  // 1. API oficial pública de Telegraph (CORS abierto)
  try {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = setTimeout(() => ctl?.abort(), 7000);
    const res = await fetch(`https://api.telegra.ph/getPage/${slug}?return_content=true`, { credentials: 'omit', signal: ctl?.signal });
    clearTimeout(t);
    if (res.ok) {
      const json = await res.json();
      if (json?.ok && json?.result?.content) return { slug, events: parseTelegraphContent(json.result.content) };
      if (json?.error === 'PAGE_NOT_FOUND') return null;
    }
  } catch (_) {}
  // 2. Respaldo: la página web (APK sin CORS / proxies en la web)
  const html = await fetchPageHtml(`https://telegra.ph/${slug}`, 6000).catch(() => '');
  if (!html || /PAGE_NOT_FOUND|404 Not Found/i.test(html.slice(0, 2000))) return null;
  return { slug, events: parseTelegraphHtml(html) };
}

function sameDay(pageDate, d) {
  return pageDate && pageDate.day === d.getDate() && pageDate.month === d.getMonth() + 1
    && (!pageDate.year || pageDate.year === d.getFullYear());
}

/**
 * Descarga y parsea la agenda de Telegra.ph del día `date`.
 * Se piden a la vez las direcciones candidatas y se elige la que trae ese día en su cabecera.
 */
export async function fetchDailyTelegraphAgenda(date = new Date(), base = DEFAULT_BASE) {
  const d = date instanceof Date ? date : new Date(date);
  const key = `${base}|${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  if (cachedAgenda.key === key && Date.now() - cachedAgenda.at < CACHE_TTL_MS) return cachedAgenda.events;

  const slugs = getTelegraphSlugsForDate(d, base);
  const pages = (await Promise.all(slugs.map(s => fetchTelegraphPage(s).catch(() => null)))).filter(p => p && p.events.length);
  const { mm, dd } = slugDate(d);
  const sameDateSlug = (s) => s.endsWith(`-${mm}-${dd}`) || s.endsWith(`-${dd}-${mm}`);

  // 1. Página cuya cabecera dice ese día (la de más eventos si hay varias)
  let chosen = pages.filter(p => sameDay(p.events.pageDate, d)).sort((a, b) => b.events.length - a.events.length)[0];
  // 2. Sin cabecera de fecha: la que lleva la fecha del día en la dirección
  if (!chosen) chosen = pages.find(p => !p.events.pageDate && sameDateSlug(p.slug));
  const events = chosen ? chosen.events : [];
  if (chosen) console.info(`[telegraphAgenda] Agenda del ${d.getDate()}/${d.getMonth() + 1} leída de ${chosen.slug}: ${events.length} eventos`);
  else console.info(`[telegraphAgenda] No hay agenda de Telegra.ph para el ${d.getDate()}/${d.getMonth() + 1} (${slugs.join(', ')})`);
  cachedAgenda = { key, at: Date.now(), events };
  return events;
}

/**
 * Cruza una lista de eventos (p. ej. leídos de Telegram) con las guías (Telegra.ph y Fuentes Guía TV).
 * Asigna hora, minutos y enlaces AceStream coincidentes a los eventos que no los tenían.
 * Marca en `usedGuides` (Set opcional) las entradas de la guía que han casado con algún evento.
 */
export function enrichEventsWithGuide(events, guideEvents, usedGuides = null) {
  if (!Array.isArray(events) || !events.length || !Array.isArray(guideEvents) || !guideEvents.length) {
    return events;
  }
  for (const ev of events) {
    // Si el evento ya tiene hora, solo vale una entrada de la guía a menos de 1 h (mismo partido)
    const near = g => ev.minutes == null || g.minutes == null || Math.abs(ev.minutes - g.minutes) <= 60;
    let candidates = guideEvents.filter(g => near(g) && matchEventTeams(ev.title, g.title));
    // Sin coincidencia exacta: un equipo igual y el otro escrito parecido ("Al Qadisiya"/"Al Qadsiah").
    // Solo para eventos sin hora y si hay UNA sola entrada así en la guía (si hay dudas, no se toca).
    if (!candidates.length && (ev.minutes == null || !ev.time)) {
      const loose = guideEvents.filter(g => !g.prevDay && near(g) && matchEventTeamsLoose(ev.title, g.title));
      if (loose.length === 1) candidates = loose;
    }
    // Sin hora: primero los partidos de hoy y, si no hay, los de la tarde/noche anterior ("Ayer HH:MM")
    const matched = candidates.sort((a, b) => (ev.minutes == null ? (Boolean(a.prevDay) - Boolean(b.prevDay)) : 0)
      || Math.abs((a.minutes ?? 0) - (ev.minutes ?? 0)) - Math.abs((b.minutes ?? 0) - (ev.minutes ?? 0)))[0];
    if (matched) {
      usedGuides?.add(matched);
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
