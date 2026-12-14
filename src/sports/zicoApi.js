// src/sports/zicoApi.js
// API pública de ZicoTV (https://zicotvhd.xyz/docs/api): eventos deportivos del día con sus fuentes
// listas para reproducir. Su web (/calendar) se monta con JavaScript y no se puede leer como listado,
// así que para cualquier dirección de ZicoTV se usa la API (JSON con CORS abierto, sin clave).
//  · GET /api/v1/events       → eventos desde las 18:00 de ayer hasta el final de mañana (hora de España)
//  · GET /api/v1/events/{id}  → un evento, con streams[] alternativos en las fuentes externas
// Se usa en dos sitios: como URL personalizada (lista de partidos con sus servidores, customLinks.js)
// y como Fuente Guía TV (horas, competición, deporte y enlaces para la agenda, guideSources.js).
import { normalizeEventTitle } from './teamNames.js';

const CACHE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
const DETAIL_TIMEOUT_MS = 5000;
const FALLBACK_BASES = ['https://zicotvhd.xyz/api/v1', 'https://bp.zicotv.cc/api/v1'];
const cache = new Map(); // base → { at, data }

// Fuentes de relleno que la API devuelve sin vídeo (https://google.com/…)
const DEAD_HOST_RE = /(^|\.)google\.[a-z.]+$/i;

const SPORT_ES = {
  soccer: 'Fútbol', basketball: 'Baloncesto', tennis: 'Tenis', 'ice hockey': 'Hockey hielo',
  handball: 'Balonmano', volleyball: 'Voleibol', 'american football': 'Fútbol americano',
  baseball: 'Béisbol', motorsport: 'Motor', rugby: 'Rugby', cricket: 'Críquet', golf: 'Golf',
  futsal: 'Fútbol sala', padel: 'Pádel', darts: 'Dardos', fighting: 'Combate', cycling: 'Ciclismo',
  afl: 'Fútbol australiano', other: '',
};

const SPORT_ICON = {
  soccer: '⚽', basketball: '🏀', tennis: '🎾', 'ice hockey': '🏒', handball: '🤾', volleyball: '🏐',
  'american football': '🏈', baseball: '⚾', motorsport: '🏁', rugby: '🏉', cricket: '🏏', golf: '⛳',
  futsal: '⚽', padel: '🎾', darts: '🎯', fighting: '🥊', cycling: '🚴', afl: '🏉',
};

/** ¿Es una dirección de ZicoTV? (zicotvhd.xyz, zicotv.cc, bp.zicotv.cc y espejos parecidos) */
export function isZicoUrl(url) {
  try { return /(^|\.)zicotv(hd)?\.[a-z]{2,}$/i.test(new URL(url).hostname); } catch (_) { return false; }
}

function basesFor(url) {
  const list = [];
  try { list.push(`${new URL(url).origin}/api/v1`); } catch (_) {}
  for (const b of FALLBACK_BASES) if (!list.includes(b)) list.push(b);
  return list;
}

async function fetchJson(url, ms) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctl?.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl?.signal, credentials: 'omit', headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** Lista de eventos en bruto de la API. Prueba el dominio de la URL y, si falla, los oficiales. */
export async function fetchZicoEvents(url, { force = false } = {}) {
  let lastErr = null;
  for (const base of basesFor(url)) {
    const hit = cache.get(base);
    if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return { base, events: hit.data };
    try {
      const json = await fetchJson(`${base}/events`, FETCH_TIMEOUT_MS);
      const events = Array.isArray(json?.data) ? json.data : [];
      cache.set(base, { at: Date.now(), data: events });
      return { base, events };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`No se pudo leer la API de ZicoTV${lastErr?.message ? ` (${lastErr.message})` : ''}`);
}

function sourceLabel(s) {
  const name = String(s?.name || '').replace(/\s+/g, ' ').trim();
  if (s?.source === 'own') return `ZicoTV · ${name || 'Canal'}${s.hd ? ' · HD' : ''}`;
  if (s?.source === 'sportsonline') return `SportsOnline · ${name || 'Canal'}`;
  return [name, s?.provider].filter(Boolean).join(' · ') || 'Servidor';
}

function sourceRank(s, label) {
  const es = /espa[nñ]ol|spanish|\bes\b|🇪🇸|castellano|dazn laliga|movistar|m\+/i.test(label) || s?.language === 'es';
  let r = s?.source === 'own' ? 0 : s?.source === 'sportsonline' ? 2 : 3;
  if (es) r -= 2;
  if (s?.is_premium) r += 5; // los canales premium solo funcionan con token de cuenta Premium
  return r;
}

/**
 * Enlaces reproducibles de un evento (mejores primero) y su nombre para el selector de servidores.
 * Incluye los streams[] alternativos que trae el detalle (/events/{id}).
 */
export function zicoLinks(ev, max = Infinity) {
  const items = [];
  const push = (url, label, rank) => {
    if (!/^https?:\/\//i.test(url || '')) return;
    try { if (DEAD_HOST_RE.test(new URL(url).hostname)) return; } catch (_) { return; }
    items.push({ url, label, rank, i: items.length });
  };
  for (const s of (Array.isArray(ev?.sources) ? ev.sources : [])) {
    const label = sourceLabel(s);
    const rank = sourceRank(s, label);
    push(s.url || s.player_url, label, rank);
    for (const st of (Array.isArray(s.streams) ? s.streams : [])) {
      push(st.url, `${label} · Stream ${st.stream_no || ''}${st.hd ? ' HD' : ''}`.trim(), rank + 0.5);
    }
  }
  items.sort((a, b) => (a.rank - b.rank) || (a.i - b.i));
  const seen = new Set();
  const links = [];
  const linkNames = {};
  for (const it of items) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    links.push(it.url);
    linkNames[it.url] = it.label;
    if (links.length >= max) break;
  }
  return { links, linkNames };
}

/** Detalle de un evento con todos sus streams. Si tarda o falla, null (se usan las fuentes de la lista). */
export async function fetchZicoEventDetail(base, id) {
  if (!base || id == null) return null;
  try {
    const json = await fetchJson(`${base}/events/${encodeURIComponent(id)}`, DETAIL_TIMEOUT_MS);
    return json?.data || json || null;
  } catch (_) {
    return null;
  }
}

function pad2(n) { return String(n).padStart(2, '0'); }

function sportKey(ev) {
  return String(ev?.sport_category || '').toLowerCase().trim();
}

export function zicoSportEs(ev) {
  const k = sportKey(ev);
  return k in SPORT_ES ? SPORT_ES[k] : String(ev?.sport_category || '');
}

/** Título con los nombres de equipos corregidos (mismas reglas que el resto de Eventos). */
export function zicoTitle(ev) {
  // El título de la API ("Parma vs Fiorentina"); home/away solo si no hay título (en dardos o golf
  // home/away salen de partir el título: "World Championships | Day 4" y "Evening")
  const raw = String(ev?.title || '').trim() || (ev?.home_team && ev?.away_team ? `${ev.home_team} vs ${ev.away_team}` : '');
  return normalizeEventTitle(raw, { competition: ev?.league || '', sport: ev?.sport_category || '' }) || raw;
}

function leagueOf(ev) {
  const l = String(ev?.league || '').trim();
  return /^other$/i.test(l) ? '' : l;
}

/** ¿Tiene alguna fuente en castellano o propia de ZicoTV? */
function hasSpanishSource(ev) {
  return (Array.isArray(ev?.sources) ? ev.sources : []).some(s => sourceRank(s, sourceLabel(s)) < 1);
}

function usable(ev) {
  return ev && ev.status !== 'finished' && ev.status !== 'cancelled';
}

/**
 * Partidos para la lista propia de TGVideo (webListing.showListing): en directo primero y después por hora.
 * Solo los que no han terminado y tienen algún enlace que funcione.
 */
export function zicoMatches(events, base) {
  const out = [];
  for (const ev of events || []) {
    if (!usable(ev)) continue;
    const { links } = zicoLinks(ev);
    if (!links.length) continue;
    const ms = Date.parse(ev.start_time);
    const d = Number.isFinite(ms) ? new Date(ms) : null;
    out.push({
      id: ev.id,
      base,
      raw: ev,
      url: links[0],
      title: zicoTitle(ev),
      time: d ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : '',
      startMs: Number.isFinite(ms) ? ms : Infinity,
      competition: [zicoSportEs(ev), leagueOf(ev)].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' · '),
      live: ev.status === 'live',
      icon: SPORT_ICON[sportKey(ev)] || '🏟️',
    });
  }
  return out.sort((a, b) => (Number(b.live) - Number(a.live)) || (a.startMs - b.startMs));
}

/**
 * Enlaces y nombres de un partido elegido en la lista: pide el detalle (con streams alternativos)
 * y, si no llega a tiempo, usa las fuentes que ya traía la lista.
 */
export async function zicoMatchLinks(m) {
  const detail = await fetchZicoEventDetail(m?.base, m?.id);
  const fromDetail = detail ? zicoLinks(detail) : null;
  return fromDetail?.links?.length ? fromDetail : zicoLinks(m?.raw);
}

/**
 * Entradas para la Guía TV (agenda): { title, startMs, competition, sport, links, linkNames }.
 * Se limitan los enlaces por evento para no llenar el archivo de agenda compartido.
 * ZicoTV trae cientos de eventos de todo el mundo: solo llevan enlaces (y por tanto aparecen solos en la
 * agenda) los que tienen alguna fuente en castellano o propia de ZicoTV. El resto sirve igualmente para
 * completar hora, competición y deporte de los eventos de tus canales.
 */
export async function readZicoGuideItems(url, { maxLinks = 8 } = {}) {
  const { events } = await fetchZicoEvents(url);
  const items = [];
  for (const ev of events) {
    if (!usable(ev)) continue;
    const startMs = Date.parse(ev.start_time);
    if (!Number.isFinite(startMs)) continue;
    const { links, linkNames } = hasSpanishSource(ev) ? zicoLinks(ev, maxLinks) : { links: [], linkNames: null };
    items.push({
      title: zicoTitle(ev),
      startMs,
      competition: leagueOf(ev),
      sport: zicoSportEs(ev),
      links,
      ...(linkNames ? { linkNames } : {}),
    });
  }
  return items;
}
