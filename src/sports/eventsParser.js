// src/sports/eventsParser.js
// Convierte el texto de mensajes de Telegram en eventos deportivos del día:
// hora + competición/descripción + uno o varios enlaces.
//
// Formatos admitidos (ejemplos):
//   Cabecera "Liga Cántabra Cadete" + líneas "18:45 Equipo A vs Equipo B" + enlace debajo
//   "⚽️21:00🇪🇸 Liga Regional" + línea "Equipo A 🆚 Equipo B" + varios enlaces
//   "17.30h Final autonómica de balonmano https://..."
//   Lotes de partidos diarios con o sin hora explícita:
//   "⚽️🇪🇸 La Liga" + "Real Sociedad 🆚 Real Madrid" + enlace https://cutt.ly/...

import { normalizeEventTitle } from './teamNames.js';

const TIME_RE = /(?:^|[^\d])([01]?\d|2[0-3])\s?[:.hH]\s?([0-5]\d)(?!\d)\s*(?:h\b|hrs?\b)?/;
const URL_RE = /\b(?:https?|acestream):\/\/[^\s<>"'`]+/gi;
const EMOJI_CLEAN_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu;
const PROMO_PREFIX_RE = /^(?:nunca perdida|sigue el canal|canal de respaldo|canal oficial|contacto|donaciones|redes|web oficial|soporte)\b/i;

function trimUrl(url) {
  return String(url || '').replace(/[),.;:!?»”’\]]+$/u, '');
}

// Identificador AceStream suelto (40 caracteres hexadecimales) en una línea propia o tras "acestream"/"ace id"
const BARE_ACE_RE = /^(?:(?:ace\s*(?:stream)?\s*(?:id)?|id)\s*[:=-]?\s*)?([a-f0-9]{40})$/i;

/**
 * Enlaces de una línea de texto: http(s)://, acestream:// y, si la línea es solo un ID de 40
 * caracteres hexadecimales (o "Ace ID: …"), su acestream:// correspondiente.
 */
export function extractLinksFromLine(line) {
  const str = String(line || '');
  const urls = (str.match(URL_RE) || []).map(trimUrl).filter(Boolean);
  const rest = cleanEventText(str.replace(URL_RE, ' '));
  const ace = rest.match(BARE_ACE_RE);
  if (ace) urls.push(`acestream://${ace[1].toLowerCase()}`);
  return urls;
}

/** Enlace a un mensaje o canal de Telegram (t.me/…): no es una señal que se pueda ver. */
export function isTelegramLink(url) {
  try {
    const host = new URL(String(url || '')).hostname.replace(/^www\./i, '').toLowerCase();
    return /^(t\.me|telegram\.me|telegram\.dog)$/.test(host);
  } catch (_) { return false; }
}

/** ¿Se puede ofrecer como opción de visualización? (todo menos los enlaces de Telegram) */
export function isViewableLink(url) {
  return Boolean(url) && !isTelegramLink(url);
}

// Notas de compatibilidad que algunos canales ponen en su propia línea o tras el partido:
// "(IOS compatible)", "[Android]", "iOS compatible", "Compatible con iPhone"… No son parte del nombre.
// Antes una línea "(IOS compatible)" debajo de "21:00 Equipo A vs Equipo B" pasaba a ser el título del evento.
const COMPAT_WORDS = 'ios|iphone|ipad|android(?:\\s*tv)?|apple\\s*tv|smart\\s*tv|fire\\s*tv|chromecast|vlc|kodi|pc|m[oó]vil(?:es)?|compatibles?';
const COMPAT_PAREN_RE = new RegExp(`\\s*[(\\[][^()\\[\\]]{0,40}\\b(?:${COMPAT_WORDS})\\b[^()\\[\\]]{0,40}[)\\]]`, 'gi');
const COMPAT_BARE_RE = /\b(?:(?:ios|iphone|android|apple\s*tv|smart\s*tv)\s*(?:\/\s*(?:ios|iphone|android|pc))*\s+compatibles?|compatibles?\s+(?:con\s+|with\s+)?(?:ios|iphone|ipad|android|apple\s*tv|smart\s*tv)(?:\s*(?:\/|y|and)\s*(?:ios|iphone|ipad|android|pc))*)\b/gi;

export function stripCompatNotes(text) {
  return String(text || '').replace(COMPAT_PAREN_RE, ' ').replace(COMPAT_BARE_RE, ' ');
}

// Flechas que algunos canales ponen al final de la línea del partido: "21:00 - Granada - Tenerife ->"
const EDGE_ARROW_RE = /^\s*(?:-+>|=+>|→|➡|»|>+)\s*|\s*(?:-+>|=+>|→|➡|»|>+)\s*$/gu;

/**
 * Limpia un título ya guardado (archivo del día, caché del dispositivo): quita notas de
 * compatibilidad y flechas finales. Devuelve '' si no queda nombre (p. ej. un evento antiguo cuyo
 * título era solo "(iOS compatible)"), para poder descartarlo y que se relea de su fuente.
 */
export function sanitizeEventTitle(title) {
  return stripCompatNotes(title)
    .replace(EDGE_ARROW_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|·:•*_~]+|[\s\-–—|·:•*_~]+$/g, '')
    .trim();
}

/** Aplica sanitizeEventTitle a una lista y quita los eventos que se quedan sin nombre. */
export function sanitizeEventList(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const ev of events) {
    if (!ev) continue;
    const title = sanitizeEventTitle(ev.title);
    if (!title) continue;
    out.push(title === ev.title ? ev : { ...ev, title });
  }
  return out;
}

/** Quita emojis, banderas, notas de compatibilidad, flechas y separadores sobrantes conservando el texto legible. */
export function cleanEventText(text) {
  return stripCompatNotes(text)
    .replace(/🆚|\bvs\.?\b|\bv\.?s\.?\b/giu, ' vs ')
    .replace(EMOJI_CLEAN_RE, ' ')
    .replace(EDGE_ARROW_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|·:•*_~]+|[\s\-–—|·:•*_~]+$/g, '')
    .replace(/\s+vs\s+/gi, ' vs ')
    .trim();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Comprueba si una línea describe un enfrentamiento entre dos equipos/competidores. */
export function isMatchLine(text) {
  const clean = cleanEventText(text);
  if (!/\bvs\b/i.test(clean)) return false;
  const parts = clean.split(/\bvs\b/i).map(p => p.trim());
  return parts.length === 2 && parts[0].length >= 2 && parts[1].length >= 2;
}

/** Detecta líneas de pie de mensaje o enlaces de respaldo del canal para no asociarlos como partidos. */
export function isPromoLine(text) {
  const clean = cleanEventText(text).toLowerCase();
  return PROMO_PREFIX_RE.test(clean);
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
 * Admite eventos con hora explícita y también partidos formateados como "Equipo A vs Equipo B"
 * agrupados bajo cabeceras de competición y seguidos de uno o varios enlaces.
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
    const urls = extractLinksFromLine(line);
    const textPart = urls.some(u => u.startsWith('acestream://') && !line.includes(u)) ? '' : line.replace(URL_RE, ' ').trim();
    const timeMatch = textPart && textPart.length <= 160 ? textPart.match(TIME_RE) : null;

    // 1. Línea con hora explícita (ej: 19:00 Real Sociedad vs Real Madrid)
    if (timeMatch) {
      flush();
      const h = Number(timeMatch[1]);
      const m = Number(timeMatch[2]);
      const rest = cleanEventText(textPart.replace(timeMatch[0], ' '));
      cur = { time: `${pad2(h)}:${pad2(m)}`, minutes: h * 60 + m, label: rest, title: '', competition: header, links: [...urls] };
      continue;
    }

    // 2. Línea de enfrentamiento sin hora (ej: Real Sociedad 🆚 Real Madrid)
    if (isMatchLine(textPart)) {
      const matchTitle = cleanEventText(textPart);
      // "⚽️21:00🇪🇸 Liga Regional" y debajo "Equipo A 🆚 Equipo B": el partido hereda esa hora.
      // Antes el bloque de la hora (sin enlaces) se descartaba y el partido se quedaba sin horario.
      if (cur && cur.time && !cur.title && !cur.links.length && !isMatchLine(cur.label)) {
        if (cur.label) cur.competition = cur.label;
        cur.title = matchTitle;
        cur.links.push(...urls);
        continue;
      }
      flush();
      cur = { time: '', minutes: null, label: matchTitle, title: matchTitle, competition: header, links: [...urls] };
      continue;
    }

    const clean = cleanEventText(textPart);

    // 3. Enlaces promocionales / respaldo de canal (ej: "Nunca perdida: https://...")
    if (isPromoLine(clean)) {
      flush();
      continue;
    }

    if (cur) {
      if (clean) {
        // Si la línea de la hora ya trae el partido ("21:00 A vs B"), una línea suelta antes del enlace
        // (calidad, idioma, nota…) no sustituye al nombre del partido
        if (!cur.title && cur.links.length === 0 && !(isMatchLine(cur.label) && !isMatchLine(clean))) {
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
    // Los enlaces de Telegram (t.me/canal/123) no son señales: no se ofrecen como opción
    const links = [...new Set(b.links)].filter(isViewableLink);
    if (!links.length) continue;
    let title = b.title || b.label;
    let competition = b.competition || (b.title ? b.label : '');
    if (!title) title = competition || 'Evento';
    if (competition && competition.toLowerCase() === title.toLowerCase()) competition = '';
    // Equipos de EE. UU. traducidos literalmente → nombre oficial; españoles en inglés → castellano
    title = normalizeEventTitle(title, { competition });
    events.push({
      time: b.time || '',
      minutes: b.minutes != null && !isNaN(b.minutes) ? b.minutes : null,
      title,
      competition: competition || '',
      links,
    });
  }
  return events;
}

/** Clasifica un enlace para decidir cómo abrirlo o extraer su señal de vídeo. */
export function classifyLink(url) {
  let host = '';
  let path = '';
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^www\./i, '').toLowerCase();
    path = u.pathname.toLowerCase();
  } catch (_) {
    // Manejo de protocolos no estándar (como acestream://)
    if (String(url || '').toLowerCase().startsWith('acestream://')) {
      return { url, kind: 'acestream', playable: false, label: 'AceStream', host: 'acestream' };
    }
    return { url, kind: 'web', playable: false, label: 'Enlace', host: '' };
  }

  // 0. Enlaces AceStream (acestream://...)
  if (url.toLowerCase().startsWith('acestream://')) {
    return { url, kind: 'acestream', playable: false, label: 'AceStream', host: 'acestream' };
  }

  // 1. Enlace directo HLS (.m3u8)
  if (/\.m3u8(?:\?|$)/i.test(path)) {
    return { url, kind: 'hls', playable: true, label: 'Directo HLS', host, mime: 'application/x-mpegURL' };
  }

  // 2. Archivo de vídeo directo (.mp4, .m4v, .webm, .mkv, .mov)
  if (/\.(mp4|m4v|webm|mkv|mov)(?:\?|$)/i.test(path)) {
    return { url, kind: 'file', playable: true, label: 'Vídeo directo', host, mime: 'video/mp4' };
  }

  // 3. Emisiones en directo o vídeos de YouTube
  if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(host)) {
    let ytId = null;
    // Los ID de YouTube distinguen mayúsculas: se leen de la ruta original (path va en minúsculas)
    let rawPath = path;
    try { rawPath = new URL(url).pathname; } catch (_) {}
    if (host.includes('youtu.be')) {
      ytId = rawPath.slice(1).split(/[?#/]/)[0];
    } else if (path.startsWith('/live/')) {
      ytId = rawPath.split('/')[2];
    } else if (path.startsWith('/embed/')) {
      ytId = rawPath.split('/')[2];
    } else if (path.startsWith('/shorts/')) {
      ytId = rawPath.split('/')[2];
    } else {
      try { ytId = new URL(url).searchParams.get('v'); } catch (_) {}
    }

    // Directo permanente de un canal: youtube.com/channel/UC…/live o /embed/live_stream?channel=UC…
    let ytChannel = '';
    const chm = path.match(/^\/channel\/(uc[\w-]{20,})(?:\/live)?\/?$/i);
    if (chm && /\/live\/?$/i.test(path)) ytChannel = new URL(url).pathname.split('/')[2];
    if (ytId === 'live_stream') {
      try { ytChannel = new URL(url).searchParams.get('channel') || ''; } catch (_) {}
      ytId = null;
    }
    if (ytChannel) {
      const embedUrl = `https://www.youtube.com/embed/live_stream?channel=${encodeURIComponent(ytChannel)}&autoplay=1&playsinline=1`;
      return { url: embedUrl, rawUrl: url, kind: 'iframe', playable: true, label: 'YouTube Directo', host, mime: 'iframe' };
    }
    if (ytId) {
      const embedUrl = `https://www.youtube-nocookie.com/embed/${ytId}?autoplay=1&playsinline=1`;
      return { url: embedUrl, rawUrl: url, kind: 'iframe', playable: true, label: 'YouTube Directo', host, mime: 'iframe' };
    }
    return { url, kind: 'youtube', playable: false, label: 'YouTube', host };
  }

  // 4. Canales de Twitch
  if (/(^|\.)twitch\.tv$/.test(host)) {
    const parentDomain = typeof window !== 'undefined' ? (window.location.hostname || 'localhost') : 'localhost';
    // Reproductor ya embebido (player.twitch.tv/?channel=X&parent=otra-web): Twitch solo lo muestra si
    // "parent" es el dominio de la app, así que se rehace con el nuestro.
    if (host === 'player.twitch.tv') {
      try {
        const q = new URL(url).searchParams;
        const ch = q.get('channel');
        const vid = q.get('video');
        if (ch || vid) {
          const embedUrl = `https://player.twitch.tv/?${ch ? `channel=${encodeURIComponent(ch)}` : `video=${encodeURIComponent(vid)}`}&parent=${parentDomain}&autoplay=true`;
          return { url: embedUrl, rawUrl: url, kind: 'iframe', playable: true, label: 'Twitch Directo', host, mime: 'iframe' };
        }
      } catch (_) {}
    }
    const parts = path.split('/').filter(Boolean);
    if (parts.length && !['directory', 'videos', 'p'].includes(parts[0])) {
      const channel = parts[0];
      const embedUrl = `https://player.twitch.tv/?channel=${channel}&parent=${parentDomain}&autoplay=true`;
      return { url: embedUrl, rawUrl: url, kind: 'iframe', playable: true, label: 'Twitch Directo', host, mime: 'iframe' };
    }
    return { url, kind: 'twitch', playable: false, label: 'Twitch', host };
  }

  // 4b. Reproductores oficiales de Dailymotion (embed o player de "geo")
  if (/(^|\.)dailymotion\.com$|(^|\.)dai\.ly$/.test(host)) {
    let vid = '';
    try {
      const u = new URL(url);
      vid = u.searchParams.get('video') || '';
      if (!vid) vid = (path.match(/\/(?:embed\/)?video\/([a-z0-9]+)/i) || [])[1] || '';
      if (!vid && host.endsWith('dai.ly')) vid = path.slice(1).split('/')[0];
    } catch (_) {}
    if (/\/player\/[\w-]+\.html/i.test(path) && vid) {
      return { url, rawUrl: url, kind: 'iframe', playable: true, label: 'Dailymotion', host, mime: 'iframe' };
    }
    if (vid) {
      return { url: `https://www.dailymotion.com/embed/video/${vid}?autoplay=1`, rawUrl: url, kind: 'iframe', playable: true, label: 'Dailymotion', host, mime: 'iframe' };
    }
  }

  // 5. Enlaces a Telegram
  if (/^(t\.me|telegram\.me)$/.test(host)) {
    return { url, kind: 'telegram', playable: false, label: 'Telegram', host };
  }

  // 6. Páginas web de clubes, federaciones o plataformas (posibles reproductores de vídeo)
  return { url, kind: 'web', playable: false, canExtract: true, label: 'Web del evento', host };
}

// Orden de los enlaces de un evento: primero señales directas (HLS .m3u8, luego vídeo .mp4/.webm…),
// después AceStream y al final webs (YouTube/Twitch integrados, resto de webs y Telegram).
const LINK_RANK = { hls: 0, file: 1, acestream: 2, iframe: 3, youtube: 4, twitch: 4, web: 5, telegram: 6 };

/** Prioridad de un enlace ya clasificado (menor = antes). */
export function linkRank(link) {
  const r = LINK_RANK[link?.kind];
  return r === undefined ? 9 : r;
}

/** Clasifica y ordena los enlaces de un evento (orden estable: dentro de cada tipo se respeta el original).
 *  Los enlaces de Telegram se quitan: no son opciones de visualización. */
export function sortEventLinks(urls) {
  return (urls || []).filter(isViewableLink).map(classifyLink)
    .map((lnk, i) => ({ lnk, i }))
    .sort((a, b) => (linkRank(a.lnk) - linkRank(b.lnk)) || (a.i - b.i))
    .map(x => x.lnk);
}

/** Estado temporal del evento respecto a la hora local actual. */
export function eventStatus(ev, now = new Date()) {
  if (ev.minutes == null || isNaN(ev.minutes)) return 'upcoming';
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const diff = nowMin - ev.minutes;
  if (diff < -15) return 'upcoming';
  if (diff <= 150) return 'live';
  return 'finished';
}
