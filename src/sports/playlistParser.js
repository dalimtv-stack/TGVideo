// src/sports/playlistParser.js
// Lectura de listas de canales/eventos añadidas como URL personalizada (Fuentes → URLs personalizadas):
//  - M3U / M3U8 de IPTV (#EXTINF con tvg-logo, group-title, #EXTVLCOPT, #EXTHTTP, cabeceras "url|Referer=…").
//  - JSON con formatos habituales: array de canales, { channels|items|events|streams|data: [...] },
//    categorías anidadas ({ name, channels: [...] } o { "Fútbol": [...] }) y mapas { "Nombre": "url" }.
// Módulo puro (sin DOM ni red): devuelve eventos { title, time, competition, logo, links[], headers{url:{}} }
// listos para openEvent(). Las entradas con el mismo título y grupo se agrupan como varias señales.

const MAX_ITEMS = 5000;

/** Indicios en la URL de que es una lista (y no una web o un directo). */
export function looksLikePlaylistUrl(url) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  const path = u.pathname.toLowerCase();
  if (/\.(m3u|json)$/.test(path)) return true;
  const q = u.search.toLowerCase();
  return /[?&](type|output)=(m3u|m3u_plus|m3u8|json)\b/.test(q) || /(^|\/)get\.php$/.test(path);
}

/** URL que puede ser una lista con extensión .m3u8 (muchas listas IPTV la usan) o un directo HLS. */
export function isAmbiguousM3u8(url) {
  try { return /\.m3u8$/i.test(new URL(url).pathname); } catch (_) { return false; }
}

/** true si el texto es un HLS de vídeo (lista maestra o de segmentos), no una lista de canales. */
export function isHlsStream(text) {
  return /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|KEY|MAP|I-FRAME|INDEPENDENT-SEGMENTS|PLAYLIST-TYPE)/i.test(String(text || ''));
}

export function detectFormat(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!t) return '';
  if (/^#EXTM3U/i.test(t) || /^#EXTINF/im.test(t)) return isHlsStream(t) ? 'hls' : 'm3u';
  if (t[0] === '{' || t[0] === '[') {
    try { JSON.parse(t); return 'json'; } catch (_) { return ''; }
  }
  return '';
}

function absUrl(raw, base) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^acestream:\/\//i.test(s)) return s;
  try {
    const u = new URL(s, base || undefined);
    return /^(https?|rtmp|rtsp):$/.test(u.protocol) ? u.href : '';
  } catch (_) {
    return '';
  }
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** "10:00", ISO, epoch (s o ms) → "HH:MM" en hora local; si no se entiende, ''. */
export function normalizeTime(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'number' || /^\d{9,13}$/.test(String(value))) {
    const n = Number(value);
    const d = new Date(n < 1e12 ? n * 1000 : n);
    return isNaN(d) ? '' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  const s = String(value);
  if (/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const d = new Date(s.replace(' ', 'T'));
    if (!isNaN(d)) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  const m = s.match(/\b([01]?\d|2[0-3])[:.h]([0-5]\d)\b/);
  return m ? `${pad2(m[1])}:${m[2]}` : '';
}

/** Separa cabeceras estilo Kodi: "https://x/y.m3u8|Referer=https://a/&User-Agent=Mozilla" */
export function splitPipeHeaders(raw) {
  const s = String(raw || '').trim();
  const i = s.indexOf('|');
  if (i < 0) return { url: s, headers: {} };
  const headers = {};
  for (const part of s.slice(i + 1).split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    let val = part.slice(eq + 1);
    try { val = decodeURIComponent(val); } catch (_) {}
    headers[canonHeader(part.slice(0, eq))] = val;
  }
  return { url: s.slice(0, i), headers };
}

function canonHeader(name) {
  const n = String(name || '').trim().toLowerCase().replace(/_/g, '-');
  if (n === 'referrer' || n === 'http-referrer' || n === 'http-referer' || n === 'referer') return 'Referer';
  if (n === 'user-agent' || n === 'http-user-agent' || n === 'useragent' || n === 'ua') return 'User-Agent';
  if (n === 'origin' || n === 'http-origin') return 'Origin';
  if (n === 'cookie' || n === 'http-cookie') return 'Cookie';
  return n.replace(/(^|-)([a-z])/g, (_, a, b) => a + b.toUpperCase());
}

function cleanHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (v == null || v === '' || typeof v === 'object') continue;
    out[canonHeader(k)] = String(v);
  }
  return out;
}

// ---------------------------------------------------------------- M3U

function parseAttrs(line) {
  const attrs = {};
  const re = /([\w-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(line))) attrs[m[1].toLowerCase()] = m[2].trim();
  return attrs;
}

function extinfTitle(line) {
  // Quita los atributos entre comillas (pueden contener comas) y toma lo que va tras la primera coma
  const stripped = line.replace(/([\w-]+)\s*=\s*"[^"]*"/g, '');
  const i = stripped.indexOf(',');
  return i >= 0 ? stripped.slice(i + 1).trim() : '';
}

/** Devuelve entradas sueltas { title, url, group, logo, time, headers } de un M3U. */
export function parseM3U(text, baseUrl = '') {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const items = [];
  let cur = null;
  let pendingHeaders = {};
  let pendingGroup = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#EXTINF/i.test(line)) {
      const a = parseAttrs(line);
      const title = extinfTitle(line) || a['tvg-name'] || '';
      cur = {
        title,
        group: a['group-title'] || '',
        logo: a['tvg-logo'] || a.logo || '',
        time: normalizeTime(a['tvg-time'] || a.time || title),
        headers: {},
      };
      if (a['http-referrer'] || a.referer) cur.headers.Referer = a['http-referrer'] || a.referer;
      if (a['http-user-agent'] || a['user-agent']) cur.headers['User-Agent'] = a['http-user-agent'] || a['user-agent'];
      continue;
    }
    if (/^#EXTGRP:/i.test(line)) { pendingGroup = line.slice(8).trim(); continue; }
    if (/^#EXTVLCOPT:/i.test(line)) {
      const opt = line.slice(11);
      const eq = opt.indexOf('=');
      if (eq > 0) pendingHeaders[canonHeader(opt.slice(0, eq))] = opt.slice(eq + 1).trim();
      continue;
    }
    if (/^#EXTHTTP:/i.test(line)) {
      try { Object.assign(pendingHeaders, cleanHeaders(JSON.parse(line.slice(9)))); } catch (_) {}
      continue;
    }
    if (line[0] === '#') continue; // #EXTM3U, #KODIPROP y demás
    const { url: rawUrl, headers: pipeHeaders } = splitPipeHeaders(line);
    const url = absUrl(rawUrl, baseUrl);
    if (url) {
      const base = cur || { title: '', group: '', logo: '', time: '', headers: {} };
      items.push({
        ...base,
        group: base.group || pendingGroup,
        url,
        headers: { ...base.headers, ...pendingHeaders, ...pipeHeaders },
      });
      if (items.length >= MAX_ITEMS) break;
    }
    cur = null;
    pendingHeaders = {};
    pendingGroup = '';
  }
  return items;
}

// ---------------------------------------------------------------- JSON

const URL_KEYS = ['url', 'link', 'href', 'stream', 'stream_url', 'streamUrl', 'streamurl', 'src', 'source', 'file', 'm3u8', 'hls', 'iframe', 'embed', 'embed_url', 'embedUrl', 'video', 'video_url', 'play', 'playUrl', 'play_url'];
// Listas de señales de UN evento ({ title, streams: [{ name: 'HD', url }] })
const LINKS_KEYS = ['links', 'options', 'streams', 'sources', 'urls', 'servers', 'mirrors', 'enlaces', 'senales'];
// Listas que agrupan a otros eventos/canales ({ name: 'Fútbol', channels: [...] })
const CATEGORY_KEYS = ['channels', 'canales', 'ambits', 'countries', 'stations', 'items', 'events', 'eventos', 'matches', 'partidos', 'entries', 'list', 'lista', 'data', 'children', 'groups', 'categories'];
const TITLE_KEYS = ['title', 'name', 'label', 'event', 'match', 'channel', 'tvg_name', 'tvgName', 'titulo', 'nombre'];
const GROUP_KEYS = ['group', 'group_title', 'groupTitle', 'category', 'categoria', 'league', 'competition', 'tournament', 'liga', 'sport', 'genre'];
const LOGO_KEYS = ['logo', 'icon', 'image', 'img', 'poster', 'thumbnail', 'thumb', 'tvg_logo', 'tvgLogo'];
const TIME_KEYS = ['time', 'hour', 'hora', 'start', 'start_time', 'startTime', 'kickoff', 'date', 'datetime', 'timestamp'];
// Bloques que no son canales: licencia, guía de programación (EPG)…
const IGNORED_KEYS = new Set(['license', 'licence', 'licencia', 'epg', 'guide', 'tvg', 'meta', 'info', 'about']);
// Ficheros que nunca son vídeo (guías XMLTV, imágenes)
const NON_VIDEO = /\.(xml|xml\.gz|gz|xmltv|png|jpe?g|gif|webp|svg|ico)(\?|#|$)/i;
// Claves que no sirven como nombre de grupo
const GENERIC_CONTAINERS = new Set(['countries', 'ambits', 'stations', 'options', 'items', 'data', 'list', 'lista', 'results', 'result', 'entries', 'playlist', 'events', 'eventos', 'matches', 'partidos', 'channels', 'canales', 'streams', 'response', 'payload', 'children', 'groups', 'categories', 'links', 'sources']);

function pick(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (v != null && v !== '') return v;
  }
  return '';
}

function textOf(v) {
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
  if (typeof v === 'object') return textOf(v.name || v.title || v.label || '');
  return '';
}

function urlFromValue(v) {
  if (typeof v === 'string') return v.trim() ? v.trim() : '';
  if (v && typeof v === 'object') {
    const inner = pick(v, URL_KEYS);
    return typeof inner === 'string' ? inner : '';
  }
  return '';
}

function headersOf(obj) {
  const h = {};
  if (obj?.headers && typeof obj.headers === 'object') Object.assign(h, cleanHeaders(obj.headers));
  const ref = obj?.referer || obj?.referrer || obj?.Referer;
  const ua = obj?.user_agent || obj?.userAgent || obj?.ua || obj?.['user-agent'];
  if (typeof ref === 'string' && ref) h.Referer = ref;
  if (typeof ua === 'string' && ua) h['User-Agent'] = ua;
  if (typeof obj?.origin === 'string' && obj.origin) h.Origin = obj.origin;
  return h;
}

function titleOfObject(obj) {
  const t = textOf(pick(obj, TITLE_KEYS));
  if (t) return t;
  const home = textOf(obj.home || obj.home_team || obj.homeTeam || obj.team1 || obj.local);
  const away = textOf(obj.away || obj.away_team || obj.awayTeam || obj.team2 || obj.visitante);
  return home && away ? `${home} vs ${away}` : (home || away);
}

/** Enlaces de un objeto: su propia URL y las de sus listas de señales. */
function linksOfObject(obj, base) {
  const out = [];
  const own = pick(obj, URL_KEYS);
  if (typeof own === 'string' && own) out.push({ raw: own, headers: headersOf(obj) });
  for (const k of LINKS_KEYS) {
    const arr = obj?.[k];
    if (!Array.isArray(arr)) continue;
    for (const el of arr) {
      const raw = urlFromValue(el);
      if (raw) out.push({ raw, headers: { ...headersOf(obj), ...(el && typeof el === 'object' ? headersOf(el) : {}) } });
    }
  }
  return out;
}

/** ¿El array contiene categorías (objetos sin URL propia que agrupan a otros)? */
function isCategory(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (typeof pick(obj, URL_KEYS) === 'string' && pick(obj, URL_KEYS)) return false;
  return CATEGORY_KEYS.some(k => Array.isArray(obj[k]) && obj[k].some(el => el && typeof el === 'object'));
}

function hasNestedObjects(obj) {
  return Object.entries(obj).some(([k, v]) => !IGNORED_KEYS.has(k.toLowerCase()) && (Array.isArray(v)
    ? v.some(x => x && typeof x === 'object')
    : Boolean(v && typeof v === 'object')));
}

/** Devuelve entradas sueltas { title, url, group, logo, time, headers } de un JSON. */
export function parseJSONList(data, baseUrl = '') {
  const items = [];
  const push = (title, raw, extra = {}) => {
    if (items.length >= MAX_ITEMS) return;
    const { url: noPipe, headers: pipe } = splitPipeHeaders(raw);
    const url = absUrl(noPipe, baseUrl);
    if (!url || NON_VIDEO.test(url)) return;
    items.push({ title: title || '', url, group: extra.group || '', logo: extra.logo || '', time: extra.time || '', headers: { ...(extra.headers || {}), ...pipe } });
  };

  const fromObject = (obj, group) => {
    const title = titleOfObject(obj);
    const extra = {
      group: textOf(pick(obj, GROUP_KEYS)) || group,
      logo: textOf(pick(obj, LOGO_KEYS)),
      time: normalizeTime(pick(obj, TIME_KEYS)) || normalizeTime(title),
    };
    for (const l of linksOfObject(obj, baseUrl)) push(title, l.raw, { ...extra, headers: l.headers });
  };

  const walk = (node, group, depth) => {
    if (depth > 7 || node == null || items.length >= MAX_ITEMS) return;
    if (Array.isArray(node)) {
      for (const el of node) {
        if (typeof el === 'string') push('', el, { group });
        else if (isCategory(el)) {
          const g = textOf(pick(el, TITLE_KEYS)) || textOf(pick(el, GROUP_KEYS)) || group;
          for (const k of CATEGORY_KEYS) if (Array.isArray(el[k])) walk(el[k], g, depth + 1);
        } else if (el && typeof el === 'object') {
          if (linksOfObject(el, baseUrl).length) fromObject(el, group);
          // Sin enlaces: solo se entra si agrupa otros objetos (un canal sin señales se descarta)
          else if (hasNestedObjects(el)) walk(el, textOf(pick(el, TITLE_KEYS)) || textOf(pick(el, GROUP_KEYS)) || group, depth + 1);
        }
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (linksOfObject(node, baseUrl).length && titleOfObject(node)) { fromObject(node, group); return; }
    for (const [k, v] of Object.entries(node)) {
      if (IGNORED_KEYS.has(k.toLowerCase())) continue;
      const generic = GENERIC_CONTAINERS.has(k.toLowerCase());
      const g = generic ? group : k;
      if (Array.isArray(v)) walk(v, g, depth + 1);
      else if (typeof v === 'string' && /^(https?|acestream):\/\//i.test(v.trim()) && !URL_KEYS.includes(k) && !LOGO_KEYS.includes(k)) push(k, v, { group });
      else if (v && typeof v === 'object') walk(v, g, depth + 1);
    }
  };

  walk(data, '', 0);
  return items;
}

// ---------------------------------------------------------------- Resultado común

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
}

/** Agrupa entradas con el mismo título y grupo en un evento con varias señales. */
export function itemsToEvents(items) {
  const map = new Map();
  const events = [];
  for (const it of items) {
    let title = (it.title || '').replace(/\s+/g, ' ').trim();
    // "[10:00] Liga - A vs B" → la hora va en su columna
    if (it.time) title = title.replace(/^\[?\s*\d{1,2}[:.h]\d{2}\s*\]?\s*[-–|·]?\s*/, '').trim();
    title = title || hostOf(it.url) || it.url;
    const key = `${(it.group || '').toLowerCase()}\u0000${title.toLowerCase()}`;
    let ev = map.get(key);
    if (!ev) {
      ev = { title, time: it.time || '', competition: it.group || '', logo: it.logo || '', links: [], headers: {} };
      map.set(key, ev);
      events.push(ev);
    }
    if (!ev.links.includes(it.url)) ev.links.push(it.url);
    if (!ev.logo && it.logo) ev.logo = it.logo;
    if (!ev.time && it.time) ev.time = it.time;
    if (it.headers && Object.keys(it.headers).length) ev.headers[it.url] = it.headers;
  }
  return events;
}

/**
 * Lee el texto de una lista. Devuelve { format: 'm3u'|'json'|'hls'|'', events }.
 * 'hls' significa que es un directo de vídeo (no una lista) y debe reproducirse tal cual.
 */
export function parsePlaylist(text, baseUrl = '') {
  const format = detectFormat(text);
  if (format === 'm3u') return { format, events: itemsToEvents(parseM3U(text, baseUrl)) };
  if (format === 'json') {
    let data = null;
    try { data = JSON.parse(String(text).replace(/^\uFEFF/, '').trim()); } catch (_) {}
    return { format, events: itemsToEvents(parseJSONList(data, baseUrl)) };
  }
  return { format, events: [] };
}
