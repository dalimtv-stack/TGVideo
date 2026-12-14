// src/sports/sportsArtKeys.js
// Portadas de deportes: claves y formato del caption de las fotos. Módulo puro (sin DOM ni Telegram).
//
// Una portada se asocia a:
//   - una COMPETICIÓN: deporte + competición       → "c|futbol|mundial 2026"
//   - un PARTIDO:      competición + fecha + equipos → "m|futbol|mundial 2026|2026-07-19|espana|argentina"
// Las claves no dependen del canal: la misma competición en dos canales comparte portada, y todas las
// partes de un partido (1ª parte, 2ª parte, resumen…) comparten la imagen del partido.

export const ART_TAG = '#TGVideoPortada';

/** "Fútbol " → "futbol" (sin tildes, minúsculas, espacios simples). */
export function normArt(v) {
  return String(v ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "19/07/2026" o "2026-07-19" → "2026-07-19" ('' si no es una fecha). */
export function isoDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
}

/** Lee las líneas "Clave: valor" de un caption → { deporte, competicion, local, visitante, evento, fecha, ... }. */
export function captionFields(caption = '') {
  const out = {};
  for (const line of String(caption || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([^:]{2,30}):\s*(.+?)\s*$/);
    if (!m) continue;
    const k = normArt(m[1]).replace(/ /g, '_');
    if (!(k in out)) out[k] = m[2];
  }
  return out;
}

export function competitionKey(sport, competition) {
  const c = normArt(competition);
  return c ? `c|${normArt(sport) || '-'}|${c}` : '';
}

export function matchKey({ sport, competition, date, home, away, eventName } = {}) {
  const d = isoDate(date);
  const who = home && away ? `${normArt(home)}|${normArt(away)}` : (normArt(eventName) ? `${normArt(eventName)}|` : '');
  if (!d || !who) return '';
  return `m|${normArt(sport) || '-'}|${normArt(competition) || '-'}|${d}|${who}`;
}

/** Datos de un partido a partir del caption de uno de sus vídeos (null si no es un vídeo deportivo). */
export function matchFromCaption(caption = '') {
  const f = captionFields(caption);
  if (normArt(f.tipo) !== 'deporte') return null;
  return {
    sport: f.deporte || '',
    competition: f.competicion || '', // solo la línea «Competición:» (la «Sección:» puede ser el deporte o el evento)
    date: isoDate(f.fecha),
    home: f.local || '',
    away: f.visitante || '',
    eventName: f.evento || '',
  };
}

const fileCaption = (f) => f?.rawCaption || f?.caption || '';

/** Deporte y competición de una ficha deportiva (del caption de sus vídeos; si no hay, el nombre de la ficha). */
export function titleCompetition(t) {
  let sport = '';
  let competition = '';
  for (const f of (t?.archivos || [])) {
    const m = matchFromCaption(fileCaption(f));
    if (!m) continue;
    sport = sport || m.sport;
    competition = competition || m.competition;
    if (sport && competition) break;
  }
  const group = t?.channel?.group && t.channel.group !== 'Sin grupo' ? t.channel.group : '';
  return { sport: sport || group || '', competition: competition || t?.nombre || '' };
}

/** Clave del partido de un vídeo de la ficha ('' si su caption no trae fecha y equipos/evento). */
export function fileMatchKey(f) {
  const m = matchFromCaption(fileCaption(f));
  return m ? matchKey(m) : '';
}

/** Caption de la foto que se publica en el canal de deportes y en la videoteca. */
export function buildArtCaption(entry) {
  const lines = [ART_TAG, `Ámbito: ${entry.kind === 'match' ? 'Partido' : 'Competición'}`];
  const add = (k, v) => { if (String(v || '').trim()) lines.push(`${k}: ${String(v).trim()}`); };
  add('Deporte', entry.sport);
  add('Competición', entry.competition);
  if (entry.kind === 'match') {
    add('Local', entry.home);
    add('Visitante', entry.away);
    if (!(entry.home && entry.away)) add('Evento', entry.eventName);
    const d = isoDate(entry.date);
    if (d) add('Fecha', `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`);
  }
  return lines.join('\n');
}

/** Lee el caption de una foto de portada → entrada con su clave, o null si no lo es. */
export function parseArtCaption(caption = '') {
  const text = String(caption || '');
  if (!text.includes(ART_TAG)) return null;
  const f = captionFields(text);
  const kind = /partido/.test(normArt(f.ambito)) ? 'match' : 'competition';
  const base = { kind, sport: f.deporte || '', competition: f.competicion || '' };
  if (kind === 'competition') {
    const key = competitionKey(base.sport, base.competition);
    return key ? { ...base, key } : null;
  }
  const m = { ...base, date: isoDate(f.fecha), home: f.local || '', away: f.visitante || '', eventName: f.evento || '' };
  const key = matchKey(m);
  return key ? { ...m, key } : null;
}

/** Texto corto para la interfaz: "Mundial 2026" o "España vs Argentina (19/07/2026)". */
export function artLabel(entry = {}) {
  if (entry.kind !== 'match') return entry.competition || 'Competición';
  const d = isoDate(entry.date);
  const who = entry.home && entry.away ? `${entry.home} vs ${entry.away}` : (entry.eventName || 'Partido');
  return d ? `${who} (${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)})` : who;
}
