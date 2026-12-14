// src/sports/sportsMatches.js
// Partidos de una competición. Una ficha deportiva («Mundial 2026») guarda todos sus vídeos juntos;
// aquí se agrupan por partido (todas las partes de «España vs Argentina (19/07/2026)» van juntas)
// para mostrarlos como un carrusel igual que las series (src/ui/sportsCompetitionView.js).
// Cada partido es una ficha ligera { tipo: 'deporte', isSportsMatch: true, archivos: [partes] }
// que la pantalla de ficha normal (libraryViews.showDetail) sabe abrir y reproducir.
// Sin DOM.
import { captionFields, isoDate, fileMatchKey, normArt } from './sportsArtKeys.js';
import { sportsVideoLabel, autoSportsSynopsis } from '../upload/sportsCaption.js';

const fileCaption = (f) => f?.rawCaption || f?.caption || '';
const uploadMs = (f) => { const n = Number(f?.date) || 0; return n && n < 1e12 ? n * 1000 : n; };
const PART_TAIL_RE = /\s+-\s+(?:partido completo|completo|\d+\s*[ªº]?\s*parte|primera parte|segunda parte|pr[oó]rroga|penaltis|previa|resumen|post\s*partido|highlights)\b.*$/i;
// Sinopsis automática («Mundial 2026 · Final · España - Argentina · 19/07/2026»): repite el título y la
// línea de fecha · ronda · competición, así que no se muestra. Una escrita a mano sí.
function realSynopsis(c) {
  const syn = String(c.sinopsis || '').trim();
  if (!syn) return '';
  const auto = autoSportsSynopsis({ competition: c.competicion, round: c.jornada || c.ronda, home: c.local, away: c.visitante, eventName: c.evento, date: isoDate(c.fecha) });
  return normArt(syn) === normArt(auto) ? '' : syn;
}
const esDate = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');

/** Día del partido (caption «Fecha:»; si no, día de subida) → "aaaa-mm-dd" o ''. */
export function matchDay(f) {
  const d = isoDate(captionFields(fileCaption(f)).fecha);
  if (d) return d;
  const ms = uploadMs(f);
  return ms ? new Date(ms).toISOString().slice(0, 10) : '';
}

/** Nombre de un partido: «España vs Argentina», el evento o el nombre del vídeo sin la parte. */
function matchName(f, fichaName) {
  const c = captionFields(fileCaption(f));
  if (c.local && c.visitante) return `${c.local} vs ${c.visitante}`;
  if (c.evento) return c.evento;
  const label = sportsVideoLabel(f.captionFileName || f.fileName || f.label, fichaName) || f.episodeTitle || f.label || 'Vídeo';
  return label.replace(PART_TAIL_RE, '').replace(/\s*\(\d{1,2}\/\d{1,2}\/\d{4}\)\s*$/, '').trim() || label;
}

/**
 * Partidos de una ficha de competición, del más reciente al más antiguo.
 * Vídeos sin fecha ni equipos en el caption: se agrupan por nombre (sin la parte) y día de subida.
 */
export function buildMatchTitles(t) {
  if (!t || t.tipo !== 'deporte' || t.isSportsMatch) return [];
  const groups = new Map();
  for (const f of (t.archivos || [])) {
    if (!f) continue;
    const name = matchName(f, t.nombre);
    const key = fileMatchKey(f) || `n|${normArt(name)}|${matchDay(f)}`;
    if (!groups.has(key)) groups.set(key, { key, name, files: [] });
    groups.get(key).files.push(f);
  }
  const out = [];
  for (const g of groups.values()) {
    const parts = [...g.files].sort((a, b) => String(a.captionFileName || a.fileName || a.label || '')
      .localeCompare(String(b.captionFileName || b.fileName || b.label || ''), 'es', { numeric: true }));
    const first = parts[0];
    const c = captionFields(fileCaption(first));
    const day = matchDay(first);
    const round = c.jornada || c.ronda || '';
    const roundTxt = round ? (/^\d+$/.test(round) ? `Jornada ${round}` : round) : '';
    const last = Math.max(...parts.map(uploadMs));
    out.push({
      id: `${t.id}::partido::${g.key}`,
      tipo: 'deporte',
      isSportsMatch: true,
      competitionId: t.id,
      nombre: g.name,
      grupo: t.grupo,
      channel: t.channel,
      origen: t.origen,
      archivos: parts,
      ultimoMensajeFecha: last ? Math.round(last / 1000) : (t.ultimoMensajeFecha || 0),
      matchDate: day,
      metadata: {
        name: g.name,
        title: g.name,
        // El carrusel muestra «géneros» bajo el título: aquí, fecha · ronda · competición
        genres: [esDate(day), roundTxt, t.nombre].filter(Boolean),
        overview: realSynopsis(c),
        poster: '',
      },
    });
  }
  return out.sort((a, b) => (b.matchDate || '').localeCompare(a.matchDate || '') || (b.ultimoMensajeFecha - a.ultimoMensajeFecha));
}
