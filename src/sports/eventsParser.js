// src/sports/eventsParser.js
// Convierte el texto de mensajes de Telegram en eventos deportivos del día:
// hora + competición/descripción + uno o varios enlaces.
//
// Formatos admitidos (ejemplos):
//   Cabecera "Liga Cántabra Cadete" + líneas "18:45 Equipo A vs Equipo B" + enlace debajo
//   "⚽️21:00🇪🇸 Liga Regional" + línea "Equipo A 🆚 Equipo B" + varios enlaces
//   "17.30h Final autonómica de balonmano https://..."

const TIME_RE = /(?:^|[^\d])([01]?\d|2[0-3])\s?[:.hH]\s?([0-5]\d)(?!\d)\s*(?:h\b|hrs?\b)?/;
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

function trimUrl(url) {
  return String(url || '').replace(/[),.;:!?»”’\]]+$/u, '');
}

/** Quita emojis, banderas y separadores sobrantes conservando el texto legible. */
export function cleanEventText(text) {
  return String(text || '')
    .replace(/🆚|\bvs\.?\b|\bv\.?s\.?\b/giu, ' vs ')
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|·:•*_~]+|[\s\-–—|·:•*_~]+$/g, '')
    .replace(/\s+vs\s+/gi, ' vs ')
    .trim();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Inserta en el texto las URL de enlaces ocultos (MessageEntityTextUrl) y de botones,
 * para que el parser los asocie al bloque del evento correcto.
 */
export function expandMessageText(msg) {
  let text = String(msg?.message || msg?.text || '');
  const entities = Array.isArray(msg?.entities) ? msg.entities : [];
  const hidden = entities
    .filter(e => e && typeof e.url === 'string' && e.url && Number.isFinite(e.offset) && Number.isFinite(e.length))
    .sort((a, b) => (b.offset + b.length) - (a.offset + a.length));
  for (const e of hidden) {
    const at = e.offset + e.length;
    if (text.includes(e.url)) continue;
    text = `${text.slice(0, at)} ${e.url} ${text.slice(at)}`;
  }
  const rows = msg?.replyMarkup?.rows || [];
  const buttonUrls = [];
  for (const row of rows) {
    for (const btn of row?.buttons || []) {
      if (typeof btn?.url === 'string' && btn.url && !text.includes(btn.url)) buttonUrls.push(btn.url);
    }
  }
  if (buttonUrls.length) text += `\n${buttonUrls.join('\n')}`;
  return text;
}

/**
 * Parsea un texto y devuelve [{ time, minutes, title, competition, links: [url] }].
 * Solo devuelve eventos con hora y al menos un enlace.
 */
export function parseEventsFromText(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim());
  const blocks = [];
  let header = '';
  let cur = null;

  const flush = () => {
    if (cur) blocks.push(cur);
    cur = null;
  };

  for (const line of lines) {
    if (!line) continue;
    const urls = (line.match(URL_RE) || []).map(trimUrl).filter(Boolean);
    const textPart = line.replace(URL_RE, ' ').trim();
    const timeMatch = textPart && textPart.length <= 160 ? textPart.match(TIME_RE) : null;

    if (timeMatch) {
      flush();
      const h = Number(timeMatch[1]);
      const m = Number(timeMatch[2]);
      const rest = cleanEventText(textPart.replace(timeMatch[0], ' '));
      cur = { time: `${pad2(h)}:${pad2(m)}`, minutes: h * 60 + m, label: rest, title: '', competition: header, links: [...urls] };
      continue;
    }

    const clean = cleanEventText(textPart);
    if (cur) {
      if (clean) {
        if (!cur.title && cur.links.length === 0) {
          cur.title = clean;
        } else if (cur.links.length > 0 && urls.length === 0) {
          // Texto suelto tras los enlaces: cabecera para los eventos siguientes
          header = clean;
        }
      }
      cur.links.push(...urls);
    } else if (clean && urls.length === 0) {
      header = clean;
    }
  }
  flush();

  const events = [];
  for (const b of blocks) {
    const links = [...new Set(b.links)];
    if (!links.length) continue;
    let title = b.title || b.label;
    let competition = b.title ? (b.label || b.competition) : b.competition;
    if (!title) title = competition || 'Evento';
    if (competition && competition.toLowerCase() === title.toLowerCase()) competition = '';
    events.push({ time: b.time, minutes: b.minutes, title, competition: competition || '', links });
  }
  return events;
}

/** Clasifica un enlace para decidir cómo abrirlo. */
export function classifyLink(url) {
  let host = '';
  let path = '';
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^www\./i, '').toLowerCase();
    path = u.pathname.toLowerCase();
  } catch (_) {
    return { url, kind: 'web', playable: false, label: 'Enlace', host: '' };
  }
  if (/\.m3u8$/.test(path)) return { url, kind: 'hls', playable: true, label: 'Directo HLS', host, mime: 'application/x-mpegURL' };
  if (/\.(mp4|m4v|webm|mkv|mov)$/.test(path)) return { url, kind: 'file', playable: true, label: 'Vídeo directo', host };
  if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(host)) return { url, kind: 'youtube', playable: false, label: 'YouTube', host };
  if (/(^|\.)twitch\.tv$/.test(host)) return { url, kind: 'twitch', playable: false, label: 'Twitch', host };
  if (/^(t\.me|telegram\.me)$/.test(host)) return { url, kind: 'telegram', playable: false, label: 'Telegram', host };
  return { url, kind: 'web', playable: false, label: 'Web', host };
}

/** Estado temporal del evento respecto a la hora local actual. */
export function eventStatus(ev, now = new Date()) {
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const diff = nowMin - ev.minutes;
  if (diff < -15) return 'upcoming';
  if (diff <= 150) return 'live';
  return 'finished';
}
