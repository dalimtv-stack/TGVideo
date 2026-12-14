// src/sports/webListing.js
// Listados de partidos dentro de TGVideo para URLs personalizadas (Fuentes → URLs personalizadas).
// Muchas webs deportivas son una portada con decenas de partidos montada con JavaScript (Nuxt/Vue/React):
// el HTML del servidor no trae los enlaces y, dentro del visor, cada partido se abre en pestaña nueva
// (target="_blank"). Aquí se leen los enlaces de la página ya renderizada (APK: WebView oculto nativo,
// StreamSnifferPlugin.scrapeLinks; web: HTML del servidor si lo trae) y se muestran como lista propia,
// navegable con el mando. Al elegir un partido se abre con el lanzador de eventos de siempre
// (señal directa → WebView oculto → visor limpio).
import { isListingReaderAvailable, scrapePageLinks, cancelPageLinks } from './streamSniffer.js';
import { fetchPageHtml } from './webExtractor.js';
import { classifyLink, cleanEventText } from './eventsParser.js';
import { normalizeEventTitle } from './teamNames.js';

const CACHE_TTL_MS = 2 * 60 * 1000;
const SCRAPE_TIMEOUT_MS = 14000;
const MIN_MATCHES = 2;
const cache = new Map();
// Patrón (sintaxis común JS/Java) que usa la APK para esperar a que aparezcan enlaces de partidos
// y no darse por satisfecha con el menú de la web. Debe ser coherente con isMatchPath().
const MATCH_PATTERN = '-vs-|-v-|match[-_]?[0-9]{3,}|-[0-9]{5,}/[^/?#]+\\.html?';

const SPORT_ICON = {
  football: '⚽', soccer: '⚽', futbol: '⚽', basketball: '🏀', baloncesto: '🏀', tennis: '🎾', tenis: '🎾',
  cricket: '🏏', baseball: '⚾', hockey: '🏒', 'ice-hockey': '🏒', rugby: '🏉', volleyball: '🏐', voleibol: '🏐',
  handball: '🤾', balonmano: '🤾', 'american-football': '🏈', boxing: '🥊', mma: '🥊', motorsport: '🏁', f1: '🏁',
  golf: '⛳', esports: '🎮', others: '🏅',
};

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function baseDomain(host) {
  const p = String(host || '').toLowerCase().replace(/^www\./, '').split('.');
  return p.length <= 2 ? p.join('.') : p.slice(-2).join('.');
}

const SMALL_WORDS = new Set(['vs', 'v', 'of', 'in', 'de', 'la', 'el', 'y', 'e', 'at', 'to', 'on', 'by', 'da', 'do', 'di', 'du', 'le', 'al']);

function titleCase(s) {
  return String(s || '').split(' ').filter(Boolean).map((w, i) => {
    if (SMALL_WORDS.has(w) && i > 0) return w;
    if (w.length <= 2 && !SMALL_WORDS.has(w)) return w.toUpperCase(); // FC, CF, BG, SC…
    return w[0].toUpperCase() + w.slice(1);
  }).join(' ');
}

const NOT_MATCH = /(^|\/)(league|tournament|competition|team|teams|player|players|standings|news|noticias|blog|tag|category|categoria|search|login|register|about|contact|privacy|terms)([-/]|$)/i;

/** true si la ruta parece la página de UN partido/evento (y no una portada, liga o equipo). */
export function isMatchPath(pathname) {
  const path = String(pathname || '').toLowerCase();
  const segs = path.split('/').filter(Boolean);
  if (!segs.length) return false;
  const last = segs[segs.length - 1];
  if (NOT_MATCH.test(path) && !/-vs-|match/.test(path)) return false;
  if (/(^|[-_/])vs([-_/.]|$)|-v-/.test(path)) return true;
  if (/(^|[-_])match[-_]?\d{3,}/.test(path)) return true;
  if (/(^|[-_])(live|directo|stream|evento|event)[-_]\d{3,}/.test(path)) return true;
  // /deporte/competicion-123456/equipos.html
  return segs.length >= 3 && /-\d{5,}$/.test(segs[segs.length - 2]) && /\.html?$/.test(last);
}

function slugTitle(path) {
  const segs = path.split('/').filter(Boolean);
  const last = (segs[segs.length - 1] || '').replace(/\.html?$/i, '');
  const clean = last.replace(/-\d{1,2}-\d{4}$/, '').replace(/-\d{4,}$/, '').replace(/[-_]+/g, ' ').trim();
  return clean ? titleCase(clean).replace(/\bVs\b/g, 'vs') : '';
}

function slugCompetition(path) {
  const segs = path.split('/').filter(Boolean);
  const seg = segs.length >= 3 ? segs[segs.length - 2] : '';
  const clean = seg.replace(/[-_]?match[-_]?\d+$/i, '').replace(/-\d{3,}$/, '').replace(/[-_]+/g, ' ').trim();
  return clean ? titleCase(clean) : '';
}

function sportOf(path) {
  const segs = path.toLowerCase().split('/').filter(Boolean);
  for (const s of segs.slice(0, 3)) if (SPORT_ICON[s]) return s;
  return '';
}

/** Convierte los enlaces de la página en partidos { url, title, time, competition, live, icon }. */
export function matchesFromAnchors(anchors, pageUrl) {
  const seen = new Set();
  const out = [];
  for (const a of anchors || []) {
    let u;
    try { u = new URL(a.href, pageUrl); } catch (_) { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    // Sin filtro de dominio: estas webs redirigen a dominios espejo que cambian a menudo
    const key = u.origin + u.pathname;
    if (seen.has(key) || !isMatchPath(u.pathname)) continue;
    seen.add(key);

    const text = String(a.text || '').replace(/\s+/g, ' ').trim();
    const time = (text.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/) || [''])[0];
    // El nombre de la URL suele ser el más limpio ("pakhtakor-vs-sogdiana-jizak"); el texto de la tarjeta
    // mezcla marcador, cuotas y abreviaturas, así que solo se usa si es corto y no hay nombre en la URL.
    const fromSlug = slugTitle(u.pathname);
    const fromText = text.replace(time, '').replace(/\b(en directo|live|en vivo|directo)\b/ig, '').replace(/\s+/g, ' ').trim();
    const shortText = fromText.length <= 60 && !/\d+\.\d+/.test(fromText) ? fromText.replace(/\s+(VS|v)\s+/, ' vs ') : '';
    const rawTitle = (/ vs /i.test(` ${fromSlug} `) ? fromSlug : '') || (/ vs /.test(` ${shortText} `) ? shortText : '') || fromSlug || shortText || u.pathname;
    // Sin notas tipo "(iOS compatible)" en el nombre del partido
    const cleanTitle = cleanEventText(rawTitle) || rawTitle;
    const competition = String(a.group || '').replace(/\s+/g, ' ').replace(/(\s+(1\s*X\s*2|1X2))+\s*$/i, '').replace(/^[:\s]+/, '').replace(/:\s*/, ': ').trim().slice(0, 90) || slugCompetition(u.pathname);
    const sport = sportOf(u.pathname);
    // Nombres de equipos corregidos como en la agenda ("Royal Espanyol" → "Espanyol", "Calor de Miami" → "Miami Heat")
    const title = normalizeEventTitle(cleanTitle, { competition, sport }) || cleanTitle;
    out.push({ url: u.href, title, time, competition, live: Boolean(a.live), icon: SPORT_ICON[sport] || '🏟️' });
  }
  // En directo primero, manteniendo el orden de la web
  return out.map((m, i) => ({ m, i })).sort((x, y) => (Number(y.m.live) - Number(x.m.live)) || (x.i - y.i)).map(x => x.m);
}

function anchorsFromHtml(html, pageUrl) {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return [...doc.querySelectorAll('a[href]')].map(a => {
      let href = '';
      try { href = new URL(a.getAttribute('href'), pageUrl).href; } catch (_) {}
      const prev = a.previousElementSibling;
      return {
        href,
        text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240),
        group: prev ? (prev.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140) : '',
        live: Boolean(a.querySelector('img[src*="live"],[class*="live"],[class*="ongoing"]')),
      };
    }).filter(a => a.href);
  } catch (_) {
    return [];
  }
}

/** ¿Merece la pena buscar un listado en esta URL? (no es un stream directo ni la página de un partido) */
export function mayBeListing(url) {
  const c = classifyLink(url);
  if (c.kind !== 'web') return false;
  try { return !isMatchPath(new URL(url).pathname); } catch (_) { return false; }
}

/**
 * Lee los partidos de una URL. Devuelve { matches, reason } — reason explica por qué no hay lista
 * (se muestra en pantalla para saber dónde falla sin necesidad de Logcat).
 */
export async function readListing(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { matches: hit.matches, reason: '' };
  let anchors = [];
  // 1. HTML del servidor (rápido; vale para webs que no se montan con JavaScript)
  try {
    const html = await fetchPageHtml(url, 7000);
    if (html) anchors = anchorsFromHtml(html, url);
  } catch (_) {}
  let matches = matchesFromAnchors(anchors, url);
  let reason = '';
  if (matches.length < MIN_MATCHES) {
    if (!isListingReaderAvailable()) {
      reason = window.Capacitor?.isNativePlatform?.()
        ? 'Esta APK no tiene el lector de listados: instala la APK nueva'
        : 'La web monta los partidos con JavaScript; solo se pueden leer desde la APK';
    } else {
      // 2. APK: página renderizada en el WebView oculto (espera hasta ver enlaces de partidos)
      try {
        const rendered = await scrapePageLinks({ url, timeoutMs: SCRAPE_TIMEOUT_MS, matchPattern: MATCH_PATTERN });
        matches = matchesFromAnchors(rendered, rendered.finalUrl || url);
        console.info(`[webListing] ${rendered.length} enlaces leídos, ${matches.length} partidos (${rendered.finalUrl || url})`);
        if (matches.length < MIN_MATCHES) {
          reason = rendered.length
            ? `Leída la web (${rendered.length} enlaces) pero no se reconocen partidos`
            : `La web no ha mostrado enlaces${rendered.timedOut ? ' a tiempo' : ''}`;
        }
      } catch (err) {
        if (err?.code === 'CANCELLED') throw err;
        reason = `No se pudo leer la web: ${err?.message || err}`;
      }
    }
  }
  if (matches.length < MIN_MATCHES) matches = [];
  if (matches.length) cache.set(url, { at: Date.now(), matches });
  return { matches, reason };
}

/** Aviso breve en pantalla (abajo). También lo usa la lista de ZicoTV (zicoListing.js). */
export function showNotice(text) {
  let el = document.getElementById('sports-listing-notice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sports-listing-notice';
    el.className = 'sports-listing-notice';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 6000);
}

function overlayShell(title, subtitle, bodyHtml, actionsHtml) {
  const ov = document.createElement('div');
  ov.className = 'admin-modal-overlay sports-links-overlay sports-listing-overlay';
  ov.innerHTML = `
    <div class="admin-modal-card sports-links-card" role="dialog" aria-label="${esc(title)}">
      <div class="sports-links-head">
        <div>
          <h2>${esc(title)}</h2>
          <p class="sports-listing-sub">${esc(subtitle)}</p>
        </div>
      </div>
      ${bodyHtml}
      <div class="sports-links-actions">${actionsHtml}</div>
    </div>`;
  document.body.appendChild(ov);
  return ov;
}

/** Pantalla de espera "Buscando partidos…" con Cancelar (también con Atrás). Devuelve { close, cancelled }. */
export function showLoading(title, host) {
  const prevFocus = document.activeElement;
  const state = { cancelled: false };
  const ov = overlayShell(title, `Buscando partidos en ${host}…`,
    '<div class="sports-listing-loading"><span class="sports-listing-spinner" aria-hidden="true"></span> Leyendo la web, un momento…</div>',
    '<button type="button" class="btn-secondary" id="sports-links-close" data-focusable>Cancelar</button>');
  const close = () => { ov.remove(); };
  ov.querySelector('#sports-links-close').onclick = () => {
    state.cancelled = true;
    cancelPageLinks();
    close();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  setTimeout(() => ov.querySelector('#sports-links-close')?.focus(), 60);
  return { close, state, prevFocus };
}

/**
 * Muestra los partidos encontrados. onPick(match) abre uno; onOpenWeb() abre la web completa.
 */
export function showListing({ title, host, matches, onPick, onOpenWeb, onAddToAgenda, prevFocus, view = null }) {
  const liveCount = matches.filter(m => m.live).length;
  const sub = `${matches.length} partidos${liveCount ? ` · ${liveCount} en directo` : ''} · ${host}`;
  const ov = overlayShell(title, sub, `
      <div class="sports-links-list sports-listing-list">
        ${matches.map((m, i) => `
          <button type="button" class="sports-link-item sports-listing-item ${m.live ? 'is-playable is-live' : ''}" data-focusable data-idx="${i}">
            <span class="sports-link-icon">${m.icon}</span>
            <span class="sports-listing-main">
              <span class="sports-link-label">${esc(m.title)}</span>
              ${m.competition ? `<span class="sports-listing-comp">${esc(m.competition)}</span>` : ''}
            </span>
            <span class="sports-link-host">${m.live ? '<span class="sports-listing-live">● EN DIRECTO</span>' : esc(m.time || '')}</span>
          </button>`).join('')}
      </div>`, `
      ${onAddToAgenda ? '<button type="button" class="btn-primary" id="sports-listing-add" data-focusable title="Guarda estos partidos y sus horarios en la agenda de hoy (los repetidos se unen al evento que ya existe)">➕ Añadir a la agenda</button>' : ''}
      <button type="button" class="btn-secondary" id="sports-listing-web" data-focusable>Ver la web</button>
      <button type="button" class="btn-secondary" id="sports-links-close" data-focusable>Cerrar</button>`);
  const close = (restore = true) => {
    ov.remove();
    if (restore) { try { prevFocus?.focus?.(); } catch (_) {} }
  };
  ov.querySelector('#sports-links-close').onclick = () => { if (view) view.closed = true; close(true); };
  ov.querySelector('#sports-listing-web').onclick = () => { if (view) view.closed = false; close(false); onOpenWeb?.(); };
  const addBtn = ov.querySelector('#sports-listing-add');
  if (addBtn) {
    addBtn.onclick = async () => {
      if (addBtn.disabled) return;
      const label = addBtn.textContent;
      addBtn.disabled = true;
      addBtn.textContent = '⏳ Añadiendo…';
      try {
        const res = await onAddToAgenda(matches, {
          onProgress: ({ index, total }) => { if (total > 1) addBtn.textContent = `⏳ Añadiendo ${index}/${total}…`; },
        });
        const parts = [res.added
          ? `✓ ${res.added} ${res.added === 1 ? 'partido añadido' : 'partidos añadidos'} a la agenda`
          : 'No había partidos nuevos que añadir'];
        if (res.already) parts.push(`${res.already} ya estaban`);
        if (res.skipped) parts.push(`${res.skipped} sin hora ni equipos`);
        showNotice(parts.join(' · '));
        // Tras añadirlos se queda desactivado: así no se duplican al pulsar dos veces
        addBtn.textContent = res.added ? '✓ Añadidos' : label;
        if (!res.added) addBtn.disabled = false;
      } catch (err) {
        showNotice(`No se pudieron añadir: ${err?.message || err}`);
        addBtn.textContent = label;
        addBtn.disabled = false;
      }
      // El botón desactivado pierde el foco: se pasa a "Ver la web" para que el mando no se quede sin foco
      if (addBtn.disabled) ov.querySelector('#sports-listing-web')?.focus();
    };
  }
  ov.querySelectorAll('.sports-listing-item').forEach(btn => {
    btn.onclick = () => {
      const m = matches[Number(btn.dataset.idx)];
      if (view) { view.item = Number(btn.dataset.idx); view.closed = false; }
      close(false);
      if (m) onPick?.(m);
    };
  });
  setTimeout(() => {
    const idx = Number.isInteger(view?.item) ? view.item : null;
    const target = (idx !== null && ov.querySelector(`.sports-listing-item[data-idx="${idx}"]`)) || ov.querySelector('.sports-listing-item');
    target?.focus();
    if (idx !== null) target?.scrollIntoView?.({ block: 'center' });
  }, 60);
}

/**
 * Intenta abrir la URL como listado de partidos. Devuelve true si se ha encargado (lista mostrada
 * o búsqueda cancelada por el usuario) y false si hay que abrirla como una web normal.
 */
export async function tryOpenListing({ url, title, host, onPick, onOpenWeb, onAddToAgenda, view = null }) {
  if (!mayBeListing(url)) return false;
  // Reapertura del mismo listado (volver del reproductor): sin volver a leer la web
  if (view?.matches?.length && view.url === url) {
    showListing({ title, host, matches: view.matches, onPick, onOpenWeb, onAddToAgenda, prevFocus: document.activeElement, view });
    return true;
  }
  const cached = cache.get(url);
  const fresh = cached && Date.now() - cached.at < CACHE_TTL_MS;
  const loading = fresh ? null : showLoading(title, host);
  let matches = [];
  let reason = '';
  try {
    ({ matches, reason } = await readListing(url));
  } catch (err) {
    reason = err?.message || String(err);
    console.warn('[webListing] No se pudo leer el listado:', reason);
  }
  if (loading) {
    if (loading.state.cancelled) return true;
    loading.close();
  }
  if (!matches.length) {
    if (reason) showNotice(`Sin lista de partidos: ${reason}. Se abre la web.`);
    return false;
  }
  if (view) Object.assign(view, { url, matches, item: view.url === url ? view.item : null, closed: false });
  showListing({ title, host, matches, onPick, onOpenWeb, onAddToAgenda, prevFocus: loading?.prevFocus || document.activeElement, view });
  return true;
}
