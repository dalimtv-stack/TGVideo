// src/sports/guideSources.js
// "Fuentes Guía TV": webs de programación deportiva de donde se sacan los NOMBRES y HORAS de los
// eventos del día (no enlaces). Sirven para completar los eventos de tus canales (hora, competición,
// deporte) y para que casen mejor entre fuentes. Se configuran en guideSourcesModal.js y se
// sincronizan entre dispositivos junto con el resto de fuentes de Eventos.
//
// Cada fuente: { id, title, url, enabled, offset }.
//  · offset: ajuste horario en horas (−12…+12) que se suma a la hora leída. 0 = automático: las
//    webs con hora UTC (wheresthematch, futbolenlatv, ESPN) se pasan solas a la hora del dispositivo.
import { CapacitorHttp } from '@capacitor/core';
import { fetchPageHtml } from './webExtractor.js';
import { fetchDailyTelegraphAgenda, matchEventTeams } from './telegraphAgenda.js';
import { detectGuideType, parseGuideHtml, parseEspnScoreboard } from './guideParsers.js';
import { readZicoGuideItems } from './zicoApi.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
const pageCache = new Map(); // url → { at, items }

export const DEFAULT_GUIDES = [
  { id: 'gd_futbolenlatv', title: 'Fútbol en la TV · todos los deportes', url: 'https://www.futbolenlatv.es/deporte', enabled: true, offset: 0 },
  { id: 'gd_marca', title: 'Marca · Guía TV', url: 'https://www.marca.com/programacion-tv.html', enabled: true, offset: 0 },
  { id: 'gd_telegraph', title: 'Agenda La Flotilla (Telegra.ph)', url: 'https://telegra.ph/Agenda-deportiva-la-flotilla', enabled: true, offset: 0 },
  { id: 'gd_zicotv', title: 'ZicoTV · partidos con enlaces (API)', url: 'https://zicotvhd.xyz/calendar', enabled: true, offset: 0 },
  { id: 'gd_espn', title: 'ESPN · ligas internacionales', url: 'https://site.api.espn.com/apis/site/v2/sports', enabled: true, offset: 0 },
  { id: 'gd_wheresthematch', title: "Where's the Match (Reino Unido)", url: 'https://www.wheresthematch.com/', enabled: false, offset: 0 },
];

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

function normalizeUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return '';
    return u.href;
  } catch (_) {
    return '';
  }
}

/** Lista limpia y sin URLs repetidas. */
export function normalizeGuides(list) {
  const seen = new Set();
  const out = [];
  for (const g of (Array.isArray(list) ? list : [])) {
    const url = normalizeUrl(g?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    let host = url;
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) {}
    const off = Math.round(Number(g?.offset) || 0);
    out.push({
      id: String(g?.id || `gd_${Date.now().toString(36)}_${out.length}`),
      title: String(g?.title || '').trim().slice(0, 80) || host,
      url,
      enabled: g?.enabled !== false,
      offset: Math.max(-12, Math.min(12, off)),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Descarga (respetando el juego de caracteres: Marca va en ISO-8859-15)
// ---------------------------------------------------------------------------
function charsetOf(contentType, bytes) {
  const fromHeader = String(contentType || '').match(/charset=([\w-]+)/i);
  if (fromHeader) return fromHeader[1].toLowerCase();
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const meta = head.match(/<meta[^>]+charset=["']?([\w-]+)/i);
  return meta ? meta[1].toLowerCase() : 'utf-8';
}

function decodeBytes(bytes, contentType) {
  const cs = charsetOf(contentType, bytes);
  try { return new TextDecoder(cs).decode(bytes); } catch (_) { return new TextDecoder('utf-8').decode(bytes); }
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || '').replace(/^data:[^,]*,/, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function fetchBytes(target, ms) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctl?.abort(), ms);
  try {
    const res = await fetch(target, { signal: ctl?.signal, credentials: 'omit' });
    if (!res.ok) return '';
    const bytes = new Uint8Array(await res.arrayBuffer());
    const html = decodeBytes(bytes, res.headers.get('content-type'));
    return html.length > 200 ? html : '';
  } catch (_) {
    return '';
  } finally {
    clearTimeout(t);
  }
}

/** HTML de una guía: APK nativo → directo → proxy propio (Vercel) → proxies públicos. */
export async function fetchGuideHtml(url, timeoutMs = FETCH_TIMEOUT_MS) {
  if (isNativeAndroid() && CapacitorHttp?.get) {
    try {
      const res = await CapacitorHttp.get({
        url,
        responseType: 'arraybuffer',
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        },
      });
      const ct = res.headers?.['Content-Type'] || res.headers?.['content-type'] || '';
      const html = typeof res.data === 'string' ? decodeBytes(base64ToBytes(res.data), ct) : '';
      if (html.length > 200) return html;
    } catch (e) {
      console.warn('[guía TV] Lectura nativa fallida, se prueba otra vía:', e?.message || e);
    }
    return fetchPageHtml(url, timeoutMs);
  }
  let html = await fetchBytes(url, Math.min(timeoutMs, 6000));
  if (!html && typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) {
    html = await fetchBytes(`/api/guide-page?url=${encodeURIComponent(url)}`, timeoutMs);
  }
  if (!html) html = await fetchPageHtml(url, timeoutMs);
  return html || '';
}

// ---------------------------------------------------------------------------
// Eventos de la guía para el rango de fechas de la agenda
// ---------------------------------------------------------------------------
function pad2(n) { return String(n).padStart(2, '0'); }

function rangeBoundsMs(range) {
  const startMs = (range?.startSec || 0) * 1000;
  if (range?.isTest && Number.isFinite(range.endSec)) return { startMs, endMs: range.endSec * 1000 + 999 };
  const end = new Date(startMs);
  end.setDate(end.getDate() + 1);
  return { startMs, endMs: end.getTime() - 1 };
}

// Partidos de la tarde/noche anterior que los canales siguen anunciando hoy (NFL, NBA, Argentina…):
// se aceptan desde las 12:00 del día anterior y se muestran como "Ayer HH:MM" (minutos negativos,
// así se ordenan primero y salen como finalizados).
const PREV_DAY_FROM_HOUR = 12;

function toLocalEvent(item, guide, bounds) {
  const ms = item.startMs + (guide.offset || 0) * 3600000;
  const prevFrom = bounds.startMs - (24 - PREV_DAY_FROM_HOUR) * 3600000;
  if (ms < prevFrom || ms > bounds.endMs) return null;
  const prevDay = ms < bounds.startMs;
  const d = new Date(ms);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return {
    title: item.title,
    time: prevDay ? `Ayer ${hhmm}` : hhmm,
    minutes: d.getHours() * 60 + d.getMinutes() - (prevDay ? 1440 : 0),
    startMs: ms,
    prevDay,
    competition: item.competition || '',
    sport: item.sport || '',
    links: Array.isArray(item.links) ? item.links : [],
    ...(item.linkNames ? { linkNames: item.linkNames } : {}),
    guideSource: guide.title,
  };
}

// ---------------------------------------------------------------------------
// ESPN (JSON público con CORS abierto). Con la dirección base
// https://site.api.espn.com/apis/site/v2/sports se leen varios deportes; con una dirección
// concreta (…/sports/basketball/nba o …/scoreboard) solo esa liga.
// ---------------------------------------------------------------------------
const ESPN_BUNDLE = ['soccer/all', 'basketball/nba', 'football/nfl', 'hockey/nhl', 'baseball/mlb', 'basketball/wnba'];

function espnPaths(url) {
  let path = '';
  try { path = new URL(url).pathname; } catch (_) {}
  const m = path.match(/\/sports\/([a-z0-9-]+)\/([a-z0-9.-]+)/i);
  return m ? [`${m[1]}/${m[2]}`] : ESPN_BUNDLE;
}

function espnDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}

async function fetchJsonText(url, ms) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctl?.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl?.signal, credentials: 'omit' });
    return res.ok ? await res.text() : '';
  } catch (_) {
    return '';
  } finally {
    clearTimeout(t);
  }
}

async function readEspnItems(guide, range) {
  const { startMs } = rangeBoundsMs(range);
  // ESPN agrupa por día de EE. UU.: los partidos de madrugada en Europa están en el día anterior
  const days = [...new Set([espnDay(startMs - 86400000), espnDay(startMs)])];
  const jobs = [];
  for (const p of espnPaths(guide.url)) {
    for (const day of days) {
      const url = `https://site.api.espn.com/apis/site/v2/sports/${p}/scoreboard?dates=${day}&limit=500`;
      const cached = pageCache.get(url);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) { jobs.push(Promise.resolve(cached.items)); continue; }
      jobs.push((async () => {
        let text = await fetchJsonText(url, FETCH_TIMEOUT_MS);
        if (!text) text = await fetchGuideHtml(url);
        if (!text) throw new Error('sin respuesta');
        const items = parseEspnScoreboard(text, p.split('/')[0]);
        pageCache.set(url, { at: Date.now(), items });
        return items;
      })());
    }
  }
  const results = await Promise.allSettled(jobs);
  const ok = results.filter(r => r.status === 'fulfilled');
  if (!ok.length) throw new Error('No se pudo leer ESPN');
  const seen = new Set();
  const items = [];
  for (const r of ok) {
    for (const it of r.value) {
      const key = `${it.startMs}|${it.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  return items;
}

async function readGuideItems(guide, range) {
  const type = detectGuideType(guide.url);
  if (type === 'espn') return { type, items: await readEspnItems(guide, range) };
  // ZicoTV: API JSON con hora exacta (con su zona) y enlaces listos para reproducir
  if (type === 'zico') return { type, items: await readZicoGuideItems(guide.url) };
  if (type === 'telegraph') {
    const date = range?.startSec ? new Date(range.startSec * 1000) : new Date();
    // Base de la dirección configurada (sin la fecha): https://telegra.ph/Agenda-deportiva-la-flotilla[-12-03]
    let base = '';
    try { base = decodeURIComponent(new URL(guide.url).pathname.replace(/^\/+|\/+$/g, '')).replace(/-\d{1,2}-\d{1,2}(?:-\d+)?$/, ''); } catch (_) {}
    const list = await fetchDailyTelegraphAgenda(date, base || undefined);
    // La agenda de Telegra.ph ya trae hora local y, a veces, enlaces acestream
    return { type, local: list.map(ev => {
      const minutes = ev.minutes != null ? ev.minutes + (guide.offset || 0) * 60 : null;
      const m = minutes != null ? ((minutes % 1440) + 1440) % 1440 : null;
      return {
        ...ev,
        time: m != null ? `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}` : ev.time,
        minutes: m,
        guideSource: guide.title,
      };
    }) };
  }
  const cached = pageCache.get(guide.url);
  let items = cached && Date.now() - cached.at < CACHE_TTL_MS ? cached.items : null;
  if (!items) {
    const html = await fetchGuideHtml(guide.url);
    if (!html) throw new Error('No se pudo descargar la web');
    items = parseGuideHtml(html, type);
    pageCache.set(guide.url, { at: Date.now(), items });
  }
  return { type, items };
}

/** Lee una sola fuente (también para el botón "Probar" del modal). */
export async function fetchGuideSource(guide, range) {
  const bounds = rangeBoundsMs(range);
  const { local, items } = await readGuideItems(guide, range);
  if (local) return { events: local, total: local.length };
  const events = items.map(it => toLocalEvent(it, guide, bounds)).filter(Boolean);
  return { events, total: items.length };
}

function sameGuideEvent(a, b) {
  if (a.minutes != null && b.minutes != null && Math.abs(a.minutes - b.minutes) > 45) return false;
  if (matchEventTeams(a.title, b.title)) return true;
  const n = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
  return n(a.title) && n(a.title) === n(b.title);
}

/**
 * Lee todas las fuentes activas en paralelo. Las primeras de la lista tienen prioridad:
 * si dos guías traen el mismo evento se queda el de la primera (y se le suman los enlaces).
 */
export async function fetchGuideEvents(guides, range) {
  const active = normalizeGuides(guides).filter(g => g.enabled);
  const results = await Promise.allSettled(active.map(g => fetchGuideSource(g, range)));
  const events = [];
  const errors = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      errors.push({ name: `Guía TV · ${active[i].title}`, message: r.reason?.message || String(r.reason) });
      return;
    }
    for (const ev of r.value.events) {
      const prev = events.find(p => Boolean(p.prevDay) === Boolean(ev.prevDay) && sameGuideEvent(p, ev));
      if (!prev) { events.push(ev); continue; }
      if (ev.links?.length) prev.links = [...new Set([...(prev.links || []), ...ev.links])];
      if (ev.linkNames) prev.linkNames = { ...ev.linkNames, ...(prev.linkNames || {}) };
      if (!prev.competition && ev.competition) prev.competition = ev.competition;
      if (!prev.sport && ev.sport) prev.sport = ev.sport;
    }
  });
  return { events, errors };
}
