// src/upload/sportsCaption.js
// Datos de un partido o evento deportivo → nombre de archivo, nombre de ficha y caption de Telegram.
// Módulo puro (sin DOM ni Telegram): lo usan el formulario de subida de deportes y sus pruebas.
//
// Cómo se agrupa en la biblioteca:
//   - Canal macro "Fútbol::Deportes::tgstorage" (o cualquier "Nombre::Deportes::tgstorage"): cada
//     competición es una ficha propia gracias a la línea "Sección:" (= Competición, p. ej. "Mundial 2026").
//     Dentro de la ficha, cada vídeo se muestra como "España vs Argentina (19/07/2026) Final" y, si
//     el partido va en partes, "… - 1ª parte".
//   - Canal dedicado "Champions:Fútbol::Deportes::tgstorage": todo el canal es una ficha y cada
//     archivo aparece como un vídeo más.
// El caption no lleva "Temporada:"/"Episodio:" para que nunca se confunda con una serie.
// "Temporada deportiva" solo aparece si se rellena (ligas); en torneos como un Mundial se deja vacía.

export const SPORT_PARTS = [
  'Partido completo',
  '1ª parte',
  '2ª parte',
  'Prórroga',
  'Penaltis',
  'Resumen',
  'Previa',
  'Post partido',
  'Evento completo',
  'Otro',
];

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;

function clean(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

/** "2026-12-10" → "10/12/2026" (vacío si no es una fecha válida). */
export function formatSportDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

/** Temporada de liga sugerida: de julio en adelante empieza la siguiente (2026-12 → 2026/27). No se rellena sola. */
export function seasonLabelFor(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})/);
  const d = m ? { y: Number(m[1]), mo: Number(m[2]) } : { y: new Date().getFullYear(), mo: new Date().getMonth() + 1 };
  const start = d.mo >= 7 ? d.y : d.y - 1;
  return `${start}/${String((start + 1) % 100).padStart(2, '0')}`;
}

/** Fecha que aparece en el nombre del archivo (2026-12-10, 10-12-2026, 10.12.2026, 20261210) o ''. */
export function guessDateFromName(name = '') {
  const s = String(name || '');
  let m = s.match(/(?:^|\D)((?:19|20)\d{2})[-_. ]?(0[1-9]|1[0-2])[-_. ]?(0[1-9]|[12]\d|3[01])(?!\d)/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/(?:^|\D)(0?[1-9]|[12]\d|3[01])[-_.\/](0?[1-9]|1[0-2])[-_.\/]((?:19|20)\d{2})(?!\d)/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return '';
}

/** Parte del partido según el nombre del archivo ('' si no se reconoce). */
export function guessPartFromName(name = '') {
  const s = String(name || '').toLowerCase().replace(/[._]+/g, ' ');
  if (/\b(?:1[ªºa]?|primera|1st|first)\s*(?:parte|tiempo|half|mitad)\b|\b(?:1h|ht1|part\s*1|parte\s*1)\b/.test(s)) return '1ª parte';
  if (/\b(?:2[ªºa]?|segunda|2nd|second)\s*(?:parte|tiempo|half|mitad)\b|\b(?:2h|ht2|part\s*2|parte\s*2)\b/.test(s)) return '2ª parte';
  if (/\b(?:pr[oó]rroga|extra\s*time|overtime)\b/.test(s)) return 'Prórroga';
  if (/\b(?:penaltis|penaltys|penalties|tanda)\b/.test(s)) return 'Penaltis';
  if (/\b(?:resumen|highlights|goles|goals|extended)\b/.test(s)) return 'Resumen';
  if (/\b(?:previa|pre\s*match|prematch|pre\s*game)\b/.test(s)) return 'Previa';
  if (/\b(?:post\s*partido|post\s*match|postmatch|post\s*game)\b/.test(s)) return 'Post partido';
  if (/\b(?:full\s*match|partido\s*completo|completo)\b/.test(s)) return 'Partido completo';
  return '';
}

/** Equipos "A vs B" / "A v B" / "A contra B" en el nombre del archivo, o null. */
export function guessTeamsFromName(name = '') {
  let s = String(name || '').replace(VIDEO_EXT_RE, '').replace(/[._]+/g, ' ');
  s = s.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  s = s.replace(/(?:19|20)\d{2}[- ]?\d{2}[- ]?\d{2}/g, ' ').replace(/\b\d{1,2}[-\/]\d{1,2}[-\/](?:19|20)\d{2}\b/g, ' ');
  const m = s.match(/(?:^|\s-\s)\s*([^-]+?)\s+(?:vs\.?|v\.?|contra|x)\s+([^-]+?)(?:\s-\s|$)/i);
  if (!m) return null;
  const strip = (t) => clean(t.replace(/\b(?:1080p|720p|2160p|4k|hdtv|web[- ]?dl|x26[45]|h26[45]|aac|esp|spa|castellano|full\s*match|resumen|highlights)\b.*$/i, ''));
  const home = strip(m[1]);
  const away = strip(m[2]);
  return home && away ? { home, away } : null;
}

/** Nombre de la ficha (Sección) = la competición ("Mundial 2026"); sin competición, el evento o el deporte. */
export function sportsSectionName(d = {}) {
  return clean(d.competition) || clean(d.eventName) || clean(d.sport) || 'Deportes';
}

/** "Jornada 12" o "12" → { key: 'Jornada', value: '12' }; "Final", "Octavos (ida)" → { key: 'Ronda', value }. */
export function sportsRoundLine(round) {
  const r = clean(round);
  if (!r) return null;
  const m = r.match(/^(?:jornada|j\.?|matchday|fecha)?\s*(\d{1,3})$/i);
  return m ? { key: 'Jornada', value: m[1] } : { key: 'Ronda', value: r };
}

/** Texto de la ronda tal como va en el nombre: "Final", "Jornada 12". */
function roundText(round) {
  const line = sportsRoundLine(round);
  if (!line) return '';
  return line.key === 'Jornada' ? `Jornada ${line.value}` : line.value;
}

/**
 * "España vs Argentina (19/07/2026) Final Mundial 2026.mp4"; si no es el partido completo,
 * se añade la parte: "… Final Mundial 2026 - 1ª parte.mp4".
 * opts.forDisk: true cambia "/" por "-" en la fecha (nombre real del archivo en Telegram y al descargar).
 */
export function buildSportsFileName(d = {}, ext = '.mp4', opts = {}) {
  const home = clean(d.home);
  const away = clean(d.away);
  const who = home && away ? `${home} vs ${away}` : (clean(d.eventName) || home || away || 'Evento');
  const date = formatSportDate(d.date);
  const part = clean(d.part);
  let name = [`${who}${date ? ` (${date})` : ''}`, roundText(d.round), clean(d.competition)].filter(Boolean).join(' ');
  if (part && part !== 'Partido completo' && part !== 'Evento completo') name += ` - ${part}`;
  name = opts.forDisk ? name.replace(/\//g, '-').replace(/[\\:*?"<>|]+/g, '-') : name.replace(/[\\:*?"<>|]+/g, '-');
  const cleanExt = /^\.[a-z0-9]{2,5}$/i.test(ext || '') ? ext : '.mp4';
  return `${clean(name)}${cleanExt}`;
}

/**
 * Nombre de un vídeo dentro de su ficha: el nombre de archivo sin extensión y sin repetir la
 * competición que ya da nombre a la ficha → "España vs Argentina (19/07/2026) Final - 1ª parte".
 */
export function sportsVideoLabel(fileName, fichaName = '') {
  let s = clean(String(fileName || '').replace(VIDEO_EXT_RE, ''));
  const ficha = clean(fichaName);
  if (s && ficha) {
    const esc = ficha.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = clean(s.replace(new RegExp(`\\s+${esc}(?=\\s+-\\s|$)`, 'i'), ''));
    if (stripped) s = stripped;
  }
  return s;
}

/** Fecha "dd/mm/aaaa" del caption → marca de tiempo para ordenar los partidos (0 si no hay). */
export function sportsCaptionDate(caption = '') {
  const m = String(caption || '').match(/^\s*fecha:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/im);
  return m ? Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : 0;
}

/** Descripción automática cuando no se escribe una. */
export function autoSportsSynopsis(d = {}) {
  const home = clean(d.home);
  const away = clean(d.away);
  const bits = [
    clean(d.competition),
    roundText(d.round),
    home && away ? `${home} - ${away}` : clean(d.eventName),
    formatSportDate(d.date),
  ].filter(Boolean);
  return bits.join(' · ');
}

/**
 * Caption de Telegram para un vídeo deportivo (se deja sitio para las líneas de subida por partes).
 * @param {object} d  { fileName, sport, competition, seasonLabel, round, home, away, eventName, date, result, part, synopsis }
 */
export function buildSportsCaption(d = {}) {
  const lines = [];
  const add = (k, v) => { const c = clean(v); if (c) lines.push(`${k}: ${c}`); };
  add('Nombre de archivo', d.fileName);
  add('Sección', sportsSectionName(d));
  lines.push('Tipo: Deporte');
  add('Deporte', d.sport);
  add('Competición', d.competition);
  add('Temporada deportiva', d.seasonLabel);
  const round = sportsRoundLine(d.round);
  if (round) add(round.key, round.value);
  add('Local', d.home);
  add('Visitante', d.away);
  if (!(clean(d.home) && clean(d.away))) add('Evento', d.eventName);
  add('Fecha', formatSportDate(d.date));
  add('Resultado', d.result);
  add('Parte', d.part);
  let base = lines.join('\n');
  const synopsis = clean(d.synopsis) || autoSportsSynopsis(d);
  if (synopsis) {
    // Máx. ~850 caracteres en total: la subida por partes añade luego "Partes:" y "Tamaño:".
    const room = 850 - base.length - '\nSinopsis: '.length;
    if (room > 30) base += `\nSinopsis: ${synopsis.length > room ? `${synopsis.slice(0, room - 1).trim()}…` : synopsis}`;
  }
  return base.slice(0, 900);
}
