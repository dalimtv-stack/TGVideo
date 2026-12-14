// src/sports/adShield.js
// "Modo limpio" para webs de retransmisión cargadas en el reproductor web de Eventos.
// Descarga el HTML de la web, quita scripts e iframes de publicidad conocidos y le inyecta un
// limpiador que, ya dentro de la página, elimina capas flotantes (anuncios con "X" por encima
// del reproductor), popups y redirecciones. El resultado se carga en un <iframe srcdoc> aislado
// (sandbox sin allow-same-origin ni allow-popups ni allow-top-navigation).
//
// Límite técnico: si el reproductor real está dentro de OTRO iframe de un tercer dominio, su
// interior no se puede tocar desde aquí; por eso, cuando la web solo envuelve a un reproductor
// embebido, se carga directamente ese reproductor (también limpio) en lugar de la web completa.

/** Dominios de publicidad, rastreo y popunders habituales en webs de directos. */
export const AD_HOST_PATTERNS = [
  'doubleclick', 'googlesyndication', 'googleadservices', 'adservice.google', 'googletagmanager',
  'google-analytics', 'adsystem', 'adnxs', 'taboola', 'outbrain', 'popads', 'popcash', 'propellerads',
  'propu.sh', 'onclickads', 'onclkds', 'adsterra', 'exoclick', 'juicyads', 'trafficjunky', 'hilltopads',
  'adcash', 'clickadu', 'mgid', 'revcontent', 'yllix', 'a-ads', 'coinzilla', 'bidvertiser', 'adf.ly',
  'shorte.st', 'ouo.io', 'histats', 'clicksgear', 'popmyads', 'richpush', 'pushame', 'monetag',
  'highperformanceformat', 'profitablecpmrate', 'effectivecpmgate', 'displayvertising', 'realsrv',
  'adskeeper', 'acint.net', 'ad-maven', 'admaven', 'betteradsystem', 'galaksion', 'pushnami',
  'imasdk.googleapis', 'amazon-adsystem', 'criteo', 'pubmatic', 'rubiconproject', 'openx',
  'scorecardresearch', 'quantserve', 'hotjar', 'yandex.ru/metrika', 'mc.yandex', 'facebook.net',
  'disqus', 'addthis', 'sharethis', 'cloudfront.net/ads', '/ads/', '/ad.js', 'adblock', 'disable-devtool',
  'devtools-detector',
  ...BLOCKED_IMAGE_HOSTS_LIST(),
];

/**
 * Hosts de imágenes que no se muestran nunca al cargar una web (banners servidos desde CDN propios).
 * Se añaden también a AD_HOST_PATTERNS: el visor limpio de la APK los bloquea en la red y el limpiador
 * de la web los quita del documento.
 */
function BLOCKED_IMAGE_HOSTS_LIST() {
  return ['storageimagedisplay.com'];
}
export const BLOCKED_IMAGE_HOSTS = BLOCKED_IMAGE_HOSTS_LIST();

/** CSS que oculta imágenes y fondos de los hosts bloqueados aunque lleguen a cargarse. */
function blockedImagesCss() {
  return BLOCKED_IMAGE_HOSTS.map(h => (
    `img[src*="${h}"],img[srcset*="${h}"],img[data-src*="${h}"],img[data-lazy-src*="${h}"],source[srcset*="${h}"],` +
    `input[type="image"][src*="${h}"]{display:none!important}[style*="${h}"]{background-image:none!important}`
  )).join('');
}

export function isAdUrl(url) {
  const s = String(url || '').toLowerCase();
  if (!s) return false;
  return AD_HOST_PATTERNS.some(p => s.includes(p));
}

/** Puntuación de un iframe como "reproductor" (mayor = más probable). Negativo = descartar. */
export function scorePlayerIframe(url, attrs = '') {
  const s = String(url || '').toLowerCase();
  if (!s || s.startsWith('about:') || s.startsWith('javascript:')) return -100;
  if (isAdUrl(s)) return -100;
  const a = String(attrs || '').toLowerCase();
  let score = 0;
  if (/embed|player|play|live|directo|stream|video|tv|canal|channel|watch|evento|m3u8|hls|cast/.test(s)) score += 5;
  if (/youtube|twitch|dailymotion|vimeo|facebook\.com\/plugins\/video|kick\.com/.test(s)) score += 4;
  if (/allowfullscreen|allow=["'][^"']*(fullscreen|autoplay)/.test(a)) score += 4;
  if (/chat|comment|banner|cookie|consent|recaptcha|captcha|login|share|social|widget|newsletter/.test(s)) score -= 6;
  const w = a.match(/width=["']?(\d+)/); const h = a.match(/height=["']?(\d+)/);
  if ((w && Number(w[1]) > 0 && Number(w[1]) < 120) || (h && Number(h[1]) > 0 && Number(h[1]) < 90)) score -= 8;
  if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(a)) score -= 8;
  return score;
}

/** Script que se ejecuta dentro de la página limpia, ANTES que cualquier script de la web. */
const CLEANER_SCRIPT = String.raw`
(function(){
  try {
    var noop = function(){ return null; };
    window.open = noop;
    try { Object.defineProperty(window, 'open', { value: noop, writable: false }); } catch(e){}
    // Almacenamiento simulado: el origen aislado no tiene localStorage/cookies y algunos reproductores fallan sin ellos
    var mem = function(){ var d = {}; return { getItem:function(k){ return Object.prototype.hasOwnProperty.call(d,k) ? d[k] : null; }, setItem:function(k,v){ d[k]=String(v); }, removeItem:function(k){ delete d[k]; }, clear:function(){ d={}; }, key:function(i){ return Object.keys(d)[i] || null; }, get length(){ return Object.keys(d).length; } }; };
    ['localStorage','sessionStorage'].forEach(function(n){ try { window[n].getItem('x'); } catch(e){ try { Object.defineProperty(window, n, { value: mem() }); } catch(_){} } });
    try { document.cookie; } catch(e){ var jar=''; try { Object.defineProperty(document, 'cookie', { get:function(){ return jar; }, set:function(v){ jar = (jar ? jar + '; ' : '') + String(v).split(';')[0]; } }); } catch(_){} }
    window.alert = function(){}; window.confirm = function(){ return false; }; window.print = function(){};
  } catch(e){}

  var AD = ${JSON.stringify(AD_HOST_PATTERNS)};
  function isAd(u){ u = String(u || '').toLowerCase(); if (!u) return false; for (var i=0;i<AD.length;i++){ if (u.indexOf(AD[i]) !== -1) return true; } return false; }

  // Bloquear inserción de scripts/iframes de publicidad añadidos dinámicamente
  try {
    var origAppend = Node.prototype.appendChild, origInsert = Node.prototype.insertBefore;
    var blocked = function(n){ try { return n && n.tagName && /^(SCRIPT|IFRAME)$/.test(n.tagName) && isAd(n.src || n.getAttribute('src')); } catch(e){ return false; } };
    Node.prototype.appendChild = function(n){ if (blocked(n)) return n; return origAppend.call(this, n); };
    Node.prototype.insertBefore = function(n, r){ if (blocked(n)) return n; return origInsert.call(this, n, r); };
  } catch(e){}

  // Enlaces: la publicidad se bloquea y los enlaces legítimos los abre TGVideo (el padre carga la página
  // siguiente en este mismo visor). Sin allow-popups: nada se abre fuera de TGVideo.
  function sameSite(h){
    try {
      var x = new URL(h, document.baseURI).hostname.replace(/^www\./, ''), y = new URL(document.baseURI).hostname.replace(/^www\./, '');
      if (!x || !y) return false;
      return x === y || x.slice(-(y.length + 1)) === '.' + y || y.slice(-(x.length + 1)) === '.' + x;
    } catch(e){ return false; }
  }
  function navLink(ev){
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return null;
    var raw = a.getAttribute('href') || '';
    if (!raw || raw.charAt(0) === '#' || /^(javascript|mailto|tel):/i.test(raw)) return null;
    return /^https?:/i.test(a.href) ? a : null;
  }
  document.addEventListener('click', function(ev){
    var a = navLink(ev); if (!a) return;
    // Publicidad y ventanas nuevas hacia otros sitios: bloqueadas
    if (isAd(a.href) || (a.target === '_blank' && !sameSite(a.href))) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  }, true);
  document.addEventListener('click', function(ev){
    if (ev.defaultPrevented) return; // la propia web ya gestionó el clic (pestañas, reproductor…)
    var a = navLink(ev); if (!a) return;
    ev.preventDefault();
    try { parent.postMessage({ tgvNav: a.href }, '*'); } catch(e){}
  }, false);

  function hasPlayer(el){
    try { return !!(el.matches('video,iframe,object,embed') || el.querySelector('video, iframe:not([src*="ads"]), object, embed, [class*="jwplayer"], [class*="video-js"], [id*="player"], [class*="player"], [class*="clappr"], [class*="plyr"]')); } catch(e){ return false; }
  }
  function isOverlay(el){
    if (!el || el === document.body || el === document.documentElement) return false;
    var cs; try { cs = getComputedStyle(el); } catch(e){ return false; }
    if (cs.position !== 'fixed' && cs.position !== 'sticky' && cs.position !== 'absolute') return false;
    var z = parseInt(cs.zIndex, 10) || 0;
    var r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 30) return false;
    var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
    var cover = (Math.min(r.width, vw) * Math.min(r.height, vh)) / (vw * vh);
    var txt = (el.innerText || '').slice(0, 400).toLowerCase();
    var closeLike = /(^|\s)(x|×|✕|✖|cerrar|close|skip|saltar|omitir)(\s|$)/.test(txt) || !!el.querySelector('[class*="close"],[id*="close"],[aria-label*="lose"],[aria-label*="errar"]');
    var adLike = /anuncio|publicidad|advert|sponsor|patrocin|casino|apuesta|bet|bono|download|descarga|vpn|adblock/.test(txt) || /(^|[-_\s])(ad|ads|adv|banner|popup|pop|modal|overlay|interstitial|sticky|promo)([-_\s]|$)/i.test(String(el.className) + ' ' + el.id);
    if (cs.position === 'absolute' && !(adLike || (closeLike && z >= 100))) return false;
    if (hasPlayer(el)) return false;
    try { if (el.closest('[class*="player"],[id*="player"],[class*="jw-"],[class*="vjs"],[class*="video-js"],[class*="plyr"],[class*="clappr"]') && !/anuncio|publicidad|advert|casino|apuesta|sponsor/.test(txt)) return false; } catch(e){}
    return (z >= 10 && (cover > 0.25 || adLike || closeLike)) || (cs.position === 'fixed' && (adLike || closeLike));
  }
  function sweep(root){
    try {
      (root || document).querySelectorAll('script[src], iframe[src], img, source[srcset], a[href]').forEach(function(n){
        var u = (n.src || n.href || '') + ' ' + (n.getAttribute('srcset') || '') + ' ' + (n.getAttribute('data-src') || '') + ' ' + (n.getAttribute('data-lazy-src') || ''); if (!isAd(u)) return;
        if (n.tagName === 'A') { if (!hasPlayer(n)) n.remove(); } else n.remove();
      });
      document.querySelectorAll('body *').forEach(function(el){ if (isOverlay(el)) el.remove(); });
      ['html','body'].forEach(function(t){ var e = document.querySelector(t); if (e) { e.style.setProperty('overflow','auto','important'); } });
    } catch(e){}
  }
  var pending = false;
  try {
    new MutationObserver(function(){ if (pending) return; pending = true; setTimeout(function(){ pending = false; sweep(); }, 120); })
      .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style','class'] });
  } catch(e){}
  document.addEventListener('DOMContentLoaded', function(){ sweep(); });
  window.addEventListener('load', function(){ sweep(); setTimeout(sweep, 1500); setTimeout(sweep, 4000); });
  setInterval(sweep, 3000);
})();
`;

const CLEAN_CSS = `
[class*="adsbygoogle"],ins.adsbygoogle,[id^="google_ads"],[id*="taboola"],[class*="taboola"],[id*="outbrain"],
[class*="cookie-banner"],[id*="cookie-banner"],[class*="cookie-consent"],[id*="cookie-consent"],[class*="cc-window"],
[class*="cookie-notice"],[id*="cookie-notice"],[class*="gdpr"],[id*="gdpr"]{display:none!important}
html,body{background:#000!important}
`;

function escAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Devuelve el HTML limpio listo para usar en <iframe srcdoc>. */
export function buildCleanDocument(html, pageUrl, { allowImages = false } = {}) {
  let doc = String(html || '');

  // 1. Quitar scripts externos y iframes de publicidad conocidos
  doc = doc.replace(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (m, src) => (isAdUrl(src) ? '' : m));
  doc = doc.replace(/<iframe\b[^>]*\bsrc=["']([^"']+)["'][^>]*>[\s\S]*?<\/iframe>/gi, (m, src) => (isAdUrl(src) ? '' : m));
  // 2. Quitar scripts en línea de redes publicitarias (popunders, adsbygoogle, etc.)
  doc = doc.replace(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi, (m, body) => (
    /adsbygoogle|popunder|popads|propeller|exoclick|adsterra|juicyads|onclick(?:ads|a)|monetag|disable-devtool|devtools/i.test(body) ? '' : m
  ));
  // 3. Quitar meta refresh (redirecciones) y CSP de la web (impediría nuestro limpiador)
  doc = doc.replace(/<meta[^>]+http-equiv=["']?(refresh|content-security-policy)["']?[^>]*>/gi, '');
  // 4. Quitar <base> propio para usar el nuestro
  doc = doc.replace(/<base\b[^>]*>/gi, '');

  // 5. Imágenes de hosts bloqueados (img, picture/source, imágenes de fondo en línea)
  const blockedRe = BLOCKED_IMAGE_HOSTS.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  if (blockedRe) {
    const hostRe = new RegExp(blockedRe, 'i');
    doc = doc.replace(/<(img|source)\b[^>]*>/gi, (m) => (hostRe.test(m) ? '' : m));
    doc = doc.replace(/<input\b[^>]*type=["']?image[^>]*>/gi, (m) => (hostRe.test(m) ? '' : m));
  }

  // Sin imágenes de la web externa (banners, carteles de apuestas…): solo se permiten las incrustadas
  const noImages = allowImages ? '' : `<meta http-equiv="Content-Security-Policy" content="img-src data: blob:"><style>img,picture,svg image{visibility:hidden!important}*{background-image:none!important}</style>`;
  const inject = `<base href="${escAttr(pageUrl)}"><meta name="referrer" content="no-referrer-when-downgrade">${noImages}<style>${CLEAN_CSS}${blockedImagesCss()}</style><script>${CLEANER_SCRIPT}</script>`;
  if (/<head\b[^>]*>/i.test(doc)) return doc.replace(/<head\b[^>]*>/i, (h) => h + inject);
  if (/<html\b[^>]*>/i.test(doc)) return doc.replace(/<html\b[^>]*>/i, (h) => `${h}<head>${inject}</head>`);
  return `<!doctype html><html><head>${inject}</head><body>${doc}</body></html>`;
}

/**
 * Prepara la versión limpia de una web.
 * - Si la página solo envuelve a un reproductor embebido de otro dominio (un único iframe con
 *   pinta de reproductor), se usa directamente ese reproductor como página a limpiar.
 * Devuelve { srcdoc, pageUrl } o null si no se pudo descargar la web.
 */
export async function prepareCleanPage(url, fetchHtml, { allowImages = false } = {}) {
  if (!url || typeof fetchHtml !== 'function') return null;
  let pageUrl = url;
  let html = await fetchHtml(url).catch(() => '');
  if (!html) return null;
  // Webs montadas como aplicación JS (Nuxt/Next/React/Vue/Angular): reescritas en un iframe
  // aislado su router ve "about:srcdoc" y sus llamadas a la API fallan por CORS, así que la página
  // se rompe. Para estas webs no se aplica la limpieza fuerte (se cargará la original).
  if (isSpaPage(html)) return null;

  const hasOwnPlayer = /<video\b|jwplayer|clappr|video-js|videojs|plyr|hls\.js|hls\.min\.js|flowplayer|shaka/i.test(html);
  if (!hasOwnPlayer) {
    const candidates = [];
    const re = /<iframe\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)>/gi;
    let m;
    while ((m = re.exec(html))) {
      let abs = '';
      try { abs = new URL(m[2].replace(/&amp;/g, '&'), url).href; } catch (_) { continue; }
      const score = scorePlayerIframe(abs, `${m[1]} ${m[3]}`);
      if (score > 0) candidates.push({ url: abs, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    if (candidates[0] && candidates[0].score >= 5) {
      const inner = await fetchHtml(candidates[0].url).catch(() => '');
      if (inner) { pageUrl = candidates[0].url; html = inner; }
    }
  }
  return { srcdoc: buildCleanDocument(html, pageUrl, { allowImages }), pageUrl };
}

/**
 * Modo "Solo reproductor" (suave): si la web envuelve un reproductor embebido de otro dominio,
 * devuelve la URL de ese reproductor para cargarla directamente con su origen real
 * (así el reproductor funciona igual que en la web, pero sin la página y sus capas de anuncios).
 * Devuelve null si la web tiene su propio reproductor o no hay un candidato claro.
 */
export async function findPlayerEmbedUrl(url, fetchHtml) {
  if (!url || typeof fetchHtml !== 'function') return null;
  const html = await fetchHtml(url).catch(() => '');
  if (!html) return null;
  if (/<video\b|jwplayer|clappr|video-js|videojs|plyr|flowplayer|shaka-player/i.test(html)) return null;
  const candidates = [];
  const re = /<iframe\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)>/gi;
  let m;
  while ((m = re.exec(html))) {
    let abs = '';
    try { abs = new URL(m[2].replace(/&amp;/g, '&'), url).href; } catch (_) { continue; }
    if (!/^https?:/i.test(abs) || abs === url) continue;
    const score = scorePlayerIframe(abs, `${m[1]} ${m[3]}`);
    if (score >= 5) candidates.push({ url: abs, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url || null;
}

/** ¿La web es una aplicación JS de una sola página que no sobrevive a la limpieza fuerte? */
export function isSpaPage(html) {
  return /window\.__NUXT__|__NEXT_DATA__|data-n-head|data-reactroot|ng-version=|window\.__INITIAL_STATE__|id=["']__nuxt["']|id=["']__next["']/i.test(String(html || ''));
}

// ============================================================================
// Visor nativo limpio (APK): script que se inyecta al inicio de CADA marco de la web
// (también en los iframes de otros dominios), con el origen real de la web, así que el
// reproductor funciona y aun así se pueden quitar las capas de publicidad.
// ============================================================================
const VIEWER_SCRIPT = String.raw`
(function(){
  if (window.__tgvClean) return; window.__tgvClean = 1;
  var FOCUS = __FOCUS__;
  var AD = __AD__;
  function isAd(u){ u = String(u || '').toLowerCase(); if (!u) return false; for (var i=0;i<AD.length;i++){ if (u.indexOf(AD[i]) !== -1) return true; } return false; }
  try { var noop = function(){ return null; }; window.open = noop; Object.defineProperty(window, 'open', { value: noop, writable: false }); } catch(e){}
  try { window.alert = function(){}; window.confirm = function(){ return false; }; window.print = function(){}; } catch(e){}
  try {
    var oa = Node.prototype.appendChild, oi = Node.prototype.insertBefore;
    var bad = function(n){ try { return n && n.tagName && /^(SCRIPT|IFRAME)$/.test(n.tagName) && isAd(n.src || n.getAttribute('src')); } catch(e){ return false; } };
    Node.prototype.appendChild = function(n){ return bad(n) ? n : oa.call(this, n); };
    Node.prototype.insertBefore = function(n, r){ return bad(n) ? n : oi.call(this, n, r); };
  } catch(e){}
  function sameSite(h){
    try {
      var x = new URL(h, document.baseURI).hostname.replace(/^www\./, ''), y = new URL(document.baseURI).hostname.replace(/^www\./, '');
      if (!x || !y) return false;
      return x === y || x.slice(-(y.length + 1)) === '.' + y || y.slice(-(x.length + 1)) === '.' + x;
    } catch(e){ return false; }
  }
  document.addEventListener('click', function(ev){
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    if (isAd(a.href)) { ev.preventDefault(); ev.stopImmediatePropagation(); return; }
    if (a.target === '_blank') {
      // Enlace legítimo del mismo sitio (partido, canal…): se abre en el propio visor; el resto se bloquea
      if (sameSite(a.href)) a.target = '_self';
      else { ev.preventDefault(); ev.stopImmediatePropagation(); }
    }
  }, true);

  var PLAYER_SEL = 'video, iframe, object, embed, [class*="jwplayer"], [class*="video-js"], [class*="plyr"], [class*="clappr"], [id*="player"], [class*="player"]';
  function hasPlayer(el){ try { return !!(el.matches(PLAYER_SEL) || el.querySelector(PLAYER_SEL)); } catch(e){ return false; } }
  function adText(t){ return /anuncio|publicidad|advert|sponsor|patrocin|vpn|adblock/.test(t); }
  function isOverlay(el){
    if (!el || el === document.body || el === document.documentElement || el.hasAttribute('data-tgv-player') || el.hasAttribute('data-tgv-keep')) return false;
    var cs; try { cs = getComputedStyle(el); } catch(e){ return false; }
    if (cs.position !== 'fixed' && cs.position !== 'sticky' && cs.position !== 'absolute') return false;
    var r = el.getBoundingClientRect(); if (r.width < 40 || r.height < 24) return false;
    if (hasPlayer(el)) return false;
    var z = parseInt(cs.zIndex, 10) || 0;
    var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
    var cover = (Math.min(r.width, vw) * Math.min(r.height, vh)) / (vw * vh);
    var txt = (el.innerText || '').slice(0, 400).toLowerCase();
    var cls = String(el.className && el.className.baseVal != null ? el.className.baseVal : el.className) + ' ' + el.id;
    var closeLike = /(^|\s)(x|×|✕|✖|cerrar|close|skip|saltar|omitir)(\s|$)/.test(txt) || !!el.querySelector('[class*="close"],[id*="close"],[aria-label*="lose"],[aria-label*="errar"]');
    var adLike = adText(txt) || /(^|[-_\s])(ad|ads|adv|banner|popup|interstitial)([-_\s]|$)/i.test(cls);
    try { if (el.closest('[class*="player"],[id*="player"],[class*="jw-"],[class*="vjs"],[class*="video-js"],[class*="plyr"],[class*="clappr"]') && !adText(txt)) return false; } catch(e){}
    if (cs.position === 'absolute') return adLike && z >= 10;
    return (z >= 10 && (cover > 0.25 || adLike || closeLike)) || (cs.position === 'fixed' && adLike);
  }

  // "Solo reproductor": el reproductor ocupa todo el visor y el resto de la web se oculta
  function area(el){ var r = el.getBoundingClientRect(); return r.width * r.height; }
  // iframe que por su dirección o nombre es claramente un reproductor (no un banner ni un chat)
  function playerLike(el){
    try {
      if (!el || el.tagName !== 'IFRAME') return false;
      var s = String(el.src || el.getAttribute('data-src') || '') + ' ' + String(el.id || '') + ' ' + String(el.getAttribute('class') || '') + ' ' + String(el.getAttribute('name') || '');
      return /player|embed|livestream|live-stream|stream|reproductor/i.test(s) && !isAd(String(el.src || ''));
    } catch(e){ return false; }
  }
  function hasServersOutside(container, inner){
    try {
      var list = container.querySelectorAll(SRV_SEL);
      for (var i = 0; i < list.length; i++) {
        var n = list[i];
        if (!inner.contains(n) && !n.contains(inner) && clickableCount(n) >= 1) return true;
      }
    } catch(e){}
    return false;
  }
  // Botones / enlaces cortos dentro de "container" pero fuera del reproductor (servidores sin clase reconocible:
  // "HD 1", "Opción 2"…). No cuentan los controles del propio reproductor (vjs, jw, plyr, clappr, controls).
  var CTRL_SEL = '[class*="control" i],[class*="vjs" i],[class*="jw-" i],[class*="plyr" i],[class*="clappr" i],[class*="player" i],[id*="player" i]';
  function controlsOutside(container, inner){
    var n = 0;
    try {
      container.querySelectorAll('a[href], button, [role="button"], [onclick], li').forEach(function(c){
        if (n >= 2 || inner.contains(c) || c.contains(inner)) return;
        var cc = c.closest(CTRL_SEL);
        if (cc && cc !== container && container.contains(cc) && !cc.contains(inner)) return;
        var t = (c.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && t.length <= 40) n++;
      });
    } catch(e){}
    return n >= 2;
  }
  function findPlayer(){
    var best = null, bestA = 0;
    document.querySelectorAll('video, iframe, object, embed').forEach(function(el){
      var src = String(el.src || el.getAttribute('data-src') || '');
      if (el.tagName === 'IFRAME' && (isAd(src) || /chat|comment|banner|cookie|consent|captcha|login|share|social|widget/i.test(src))) return;
      var r = el.getBoundingClientRect(); if (r.width < 200 || r.height < 110) return;
      // Prioridad: <video> propio y, después, el iframe del reproductor (player.html, /embed/, livestream…)
      var a = r.width * r.height + (el.tagName === 'VIDEO' ? 1e9 : (playerLike(el) ? 5e8 : 0));
      if (a > bestA) { best = el; bestA = a; }
    });
    if (!best) return null;
    // Subir al contenedor del reproductor (controles incluidos) mientras tenga casi el mismo tamaño
    var el = best, a0 = area(best);
    while (el.parentElement && el.parentElement !== document.body && el.parentElement !== document.documentElement) {
      var p = el.parentElement, pa = area(p);
      if (pa > a0 * 1.6 || pa <= 0) break;
      // Si el contenedor de arriba incluye la lista de servidores, no se sube: antes quedaba dentro del
      // reproductor a pantalla completa, por debajo del vídeo, y no se veía (sobre todo en Android TV).
      if (hasServersOutside(p, el)) break;
      // Igual con botones de servidores sin clase reconocible: antes quedaban dentro del reproductor
      // maximizado, tapados por el vídeo, y no se podía cambiar de servidor.
      if (controlsOutside(p, el)) break;
      el = p;
    }
    return el;
  }
  var STYLE = '[data-tgv-player]{position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:var(--tgv-srv-h,0px)!important;width:100vw!important;height:calc(100vh - var(--tgv-srv-h,0px))!important;max-width:none!important;max-height:none!important;min-width:0!important;margin:0!important;padding:0!important;z-index:2147483646!important;transform:none!important;background:#000!important;border:0!important}'
    + '[data-tgv-player] video,[data-tgv-player] iframe{width:100%!important;height:100%!important;max-height:none!important}'
    + '[data-tgv-keep]{transform:none!important;filter:none!important;contain:none!important;will-change:auto!important;perspective:none!important}'
    + 'html:not([data-tgv-peek]),html:not([data-tgv-peek]) body{overflow:hidden!important;background:#000!important}'
    + 'html:not([data-tgv-peek]) body *:not([data-tgv-keep]):not([data-tgv-player]):not([data-tgv-player] *):not([data-tgv-servers]):not([data-tgv-servers] *){visibility:hidden!important}'
    // Sin lista de servidores reconocible: el reproductor ocupa la parte de arriba y debajo se ve el resto
    // de la web, que se puede desplazar (modo desplazamiento del mando) para elegir la fuente a mano.
    + 'html[data-tgv-peek],html[data-tgv-peek] body{overflow:auto!important;height:auto!important}'
    + 'html[data-tgv-peek] body{padding-top:72vh!important;background:#0b0b0f!important}'
    + 'html[data-tgv-peek] [data-tgv-player]{bottom:auto!important;height:72vh!important}'
    // Zona de servidores / fuentes de la web: barra fija debajo del reproductor, siempre visible y pulsable
    + '[data-tgv-servers]{position:fixed!important;left:0!important;right:0!important;bottom:0!important;top:auto!important;width:100vw!important;max-width:none!important;height:auto!important;max-height:34vh!important;overflow:auto!important;margin:0!important;padding:6px 10px max(8px,3vh) 10px!important;box-sizing:border-box!important;z-index:2147483647!important;transform:none!important;background:#0b0b0f!important;color:#fff!important;border:0!important;border-top:1px solid #2a2a33!important}'
    + '[data-tgv-servers],[data-tgv-servers] *{visibility:visible!important}'
    + '[data-tgv-servers] [class*="list" i]{display:flex!important;flex-wrap:wrap!important;gap:8px!important;align-items:center!important}'
    // Maximizado (botón ⛶): solo el reproductor, sin servidores ni web debajo
    + 'html[data-tgv-max] [data-tgv-player]{bottom:0!important;height:100vh!important}'
    + 'html[data-tgv-max] [data-tgv-servers]{display:none!important}'
    + '#tgv-max-btn{position:fixed!important;top:10px!important;right:10px!important;z-index:2147483647!important;visibility:visible!important;display:block!important;margin:0!important;padding:8px 14px!important;border:1px solid rgba(255,255,255,.35)!important;border-radius:999px!important;background:rgba(0,0,0,.62)!important;color:#fff!important;font:600 15px/1.2 system-ui,sans-serif!important;cursor:pointer!important;opacity:.85!important}'
    + '#tgv-max-btn:focus,#tgv-max-btn:hover{opacity:1!important;background:rgba(56,189,248,.85)!important;outline:none!important}'
    + '[data-tgv-servers] a[download],[data-tgv-servers] a[href*=".apk"],[data-tgv-servers] a[href*="t.me/"],[data-tgv-servers] a[href*="telegram."],[data-tgv-servers] [class*="apk"],[data-tgv-servers] [class*="tips"]{display:none!important}';
  var focused = null;
  var servers = null;
  // Vista previa (al cargar): reproductor arriba y, debajo, los servidores o el resto de la web.
  // El botón ⛶ Maximizar deja solo el reproductor; "☰ Servidores" vuelve a la vista previa.
  var maxed = false, wantPeek = false, origTop = 0, peekScrolled = false;
  function maxBtn(){ return document.getElementById('tgv-max-btn'); }
  function updateMaxBtn(){
    if (window !== window.top) return;
    var btn = maxBtn();
    var reveal = !!focused && (!!servers || wantPeek);
    if (!reveal) { if (btn) btn.remove(); return; }
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'tgv-max-btn';
      btn.type = 'button';
      btn.setAttribute('data-tgv-keep', '');
      btn.addEventListener('click', function(ev){ ev.preventDefault(); ev.stopPropagation(); setMaxed(!maxed); }, true);
      document.documentElement.appendChild(btn);
    }
    btn.textContent = maxed ? '☰ Servidores' : '⛶ Maximizar';
  }
  function setMaxed(on){
    maxed = !!on;
    try {
      if (maxed) document.documentElement.setAttribute('data-tgv-max', '');
      else document.documentElement.removeAttribute('data-tgv-max');
    } catch(e){}
    applyPeek();
    updateMaxBtn();
  }
  function releaseFocus(){
    try {
      document.querySelectorAll('[data-tgv-keep],[data-tgv-player],[data-tgv-servers]').forEach(function(n){ n.removeAttribute('data-tgv-keep'); n.removeAttribute('data-tgv-player'); n.removeAttribute('data-tgv-servers'); });
      var st = document.getElementById('tgv-focus-style'); if (st) st.remove();
      document.documentElement.style.removeProperty('--tgv-srv-h');
      document.documentElement.removeAttribute('data-tgv-peek');
      document.documentElement.removeAttribute('data-tgv-max');
      var b = maxBtn(); if (b) b.remove();
    } catch(e){}
    focused = null;
    servers = null;
    maxed = false;
    wantPeek = false;
    peekScrolled = false;
    srvTries = 0;
    srvLastTry = 0;
  }

  // Selector de servidores / fuentes de la propia web ("Servidores", "Server 1", "Opción 2", "Link HD"…).
  // Se busca solo en la página principal y fuera del reproductor; se elige el contenedor más externo.
  // Se usa textContent (no innerText): con el reproductor ya aislado el resto está oculto y innerText sale vacío.
  var SRV_SEL = '[class*="server" i],[id*="server" i],[class*="servidor" i],[id*="servidor" i],[class*="mirror" i],[class*="stream-list" i],[class*="streamlist" i],[class*="source-list" i],[class*="sources" i],[class*="channel-list" i],[class*="link-list" i],[class*="links-list" i],[class*="opciones" i]';
  var SRV_TEXT = /^(servidor(es)?|servers?|server\s*\d+|opci[oó]n\s*\d+|option\s*\d+|link\s*\d+|enlace\s*\d+|fuente\s*\d+|source\s*\d+|canal\s*\d+|stream\s*\d+)\b/i;
  function clickableCount(el){
    var n = 0;
    try {
      el.querySelectorAll('a, button, li, [onclick], [role="button"], [class*="item" i], [class*="btn" i]').forEach(function(c){
        var t = (c.textContent || '').trim();
        if (t && t.length <= 40) n++;
      });
    } catch(e){}
    return n;
  }
  function serversOk(el, player){
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.contains(player) || player.contains(el)) return false;
    if (el.closest('[data-tgv-player]')) return false;
    var txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt.length > 1500) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 60 && r.height < 20) return false;
    return clickableCount(el) >= 1;
  }
  function findServers(player){
    if (window !== window.top || !player) return null;
    var list = [];
    try { document.querySelectorAll(SRV_SEL).forEach(function(el){ if (serversOk(el, player)) list.push(el); }); } catch(e){}
    // Sin clases reconocibles: título visible "Servidores", "Server 1"… y se sube a su bloque
    if (!list.length) {
      try {
        document.querySelectorAll('body *').forEach(function(el){
          if (el.childElementCount > 2) return;
          var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!t || t.length > 30 || !SRV_TEXT.test(t)) return;
          var b = el;
          for (var i = 0; i < 4 && b.parentElement && b.parentElement !== document.body; i++) {
            if (clickableCount(b) >= 2) break;
            b = b.parentElement;
          }
          if (serversOk(b, player)) list.push(b);
        });
      } catch(e){}
    }
    // El más externo (no contenido en otro candidato)
    var outer = list.filter(function(el){ return !list.some(function(o){ return o !== el && o.contains(el); }); });
    if (!outer.length) return null;
    outer.sort(function(a, b){ return clickableCount(b) - clickableCount(a); });
    return outer[0];
  }
  // La búsqueda de servidores recorre toda la página: antes se repetía en cada barrido (cada 200 ms en webs
  // que cambian sin parar) y en Fire TV / Android TV con poca memoria la web iba muy lenta.
  var srvTries = 0, srvLastTry = 0;
  var SRV_MAX_TRIES = 8, SRV_RETRY_MS = 2500;
  function hasPageAround(player){
    var n = 0;
    try {
      document.querySelectorAll('a[href], button, [role="button"], [onclick], li').forEach(function(c){
        if (n > 2 || player.contains(c)) return;
        var t = (c.textContent || '').trim();
        if (t && t.length <= 60) n++;
      });
    } catch(e){}
    return n > 2;
  }
  function setPeek(on){
    wantPeek = !!on;
    applyPeek();
    updateMaxBtn();
  }
  function applyPeek(){
    var on = wantPeek && !maxed;
    try {
      if (on) document.documentElement.setAttribute('data-tgv-peek', '');
      else document.documentElement.removeAttribute('data-tgv-peek');
      // Debajo del reproductor se ve primero lo que en la web estaba justo debajo de él (los servidores
      // suelen estar ahí), no la cabecera de la página.
      if (on && !peekScrolled) { peekScrolled = true; window.scrollTo(0, Math.max(0, origTop)); }
    } catch(e){}
  }
  function applyServers(){
    if (!focused) return;
    if (servers && document.contains(servers) && servers.hasAttribute('data-tgv-servers')) { measureServers(); return; }
    servers = null;
    var now = Date.now();
    if (srvTries >= SRV_MAX_TRIES || (srvLastTry && now - srvLastTry < SRV_RETRY_MS)) return;
    srvTries++;
    srvLastTry = now;
    var el = findServers(focused);
    if (!el) {
      document.documentElement.style.removeProperty('--tgv-srv-h');
      // Tras unos intentos sin encontrarla, si la página tiene más cosas que el reproductor se deja ver debajo
      if (window === window.top && srvTries >= 1 && hasPageAround(focused)) setPeek(true);
      else updateMaxBtn();
      return;
    }
    el.setAttribute('data-tgv-servers', '');
    for (var p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) p.setAttribute('data-tgv-keep', '');
    servers = el;
    setPeek(false);
    measureServers();
  }
  function measureServers(){
    try {
      var h = servers ? Math.ceil(servers.getBoundingClientRect().height) : 0;
      var max = Math.round((window.innerHeight || 720) * 0.34);
      document.documentElement.style.setProperty('--tgv-srv-h', Math.min(h, max) + 'px');
    } catch(e){}
  }
  // Solo se aísla el reproductor si la página ES un reproductor. En listados / portadas (muchos enlaces,
  // iframes pequeños de banners) no se toca nada: así se puede pulsar cualquier elemento.
  function isPlayerPage(el){
    try {
      var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
      var frac = area(el) / (vw * vh);
      var isVideo = el.tagName === 'VIDEO' || !!(el.querySelector && el.querySelector('video'));
      // Página de un partido con su reproductor en un iframe propio (aunque la web tenga muchos enlaces
      // alrededor: marcadores, webs recomendadas…): se aísla el reproductor.
      var pf = el.tagName === 'IFRAME' ? el : (el.querySelector ? el.querySelector('iframe') : null);
      if (pf && playerLike(pf) && frac >= 0.08) return true;
      if (!isVideo && frac < 0.2) return false;
      if (window === window.top) {
        var outside = 0;
        document.querySelectorAll('a[href]').forEach(function(a){ if (!el.contains(a)) outside++; });
        if (outside > 60) return false;
      }
      return true;
    } catch(e){ return false; }
  }
  var focusLastTry = 0;
  function applyFocus(){
    if (!FOCUS || !document.body) return;
    if (focused) { if (document.contains(focused)) { applyServers(); return; } releaseFocus(); }
    var now = Date.now();
    if (focusLastTry && now - focusLastTry < 1500) return;
    focusLastTry = now;
    var el = findPlayer();
    if (!el || !isPlayerPage(el)) return;
    try { origTop = el.getBoundingClientRect().top + (window.scrollY || window.pageYOffset || 0); } catch(e){ origTop = 0; }
    el.setAttribute('data-tgv-player', '');
    for (var p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) p.setAttribute('data-tgv-keep', '');
    if (!document.getElementById('tgv-focus-style')) { var st = document.createElement('style'); st.id = 'tgv-focus-style'; st.textContent = STYLE; (document.head || document.documentElement).appendChild(st); }
    focused = el;
    applyServers();
  }
  // Barrido con freno: si recorrer la página tarda, se espera proporcionalmente más hasta el siguiente.
  // Antes cualquier cambio de la web (marcadores, contadores, el propio reproductor) lanzaba un barrido
  // completo cada 200 ms con getComputedStyle de todos los elementos, y en Fire TV la web iba a tirones.
  var lastSweepAt = 0, sweepCost = 0, sweepTimer = null;
  function minGap(){ return Math.max(700, Math.min(6000, sweepCost * 10)); }
  function sweep(){
    var t0 = Date.now();
    lastSweepAt = t0;
    try {
      document.querySelectorAll('script[src], iframe[src], img, source[srcset], a[href]').forEach(function(n){
        var u = (n.src || n.href || '') + ' ' + (n.getAttribute('srcset') || '') + ' ' + (n.getAttribute('data-src') || '') + ' ' + (n.getAttribute('data-lazy-src') || ''); if (!isAd(u)) return;
        if (n.tagName === 'A') { if (!hasPlayer(n)) n.remove(); } else n.remove();
      });
      if (document.body) document.body.querySelectorAll('*').forEach(function(el){ if (isOverlay(el)) el.style.setProperty('display', 'none', 'important'); });
      applyFocus();
    } catch(e){}
    sweepCost = Date.now() - t0;
  }
  function requestSweep(){
    if (sweepTimer) return;
    var wait = Math.max(200, minGap() - (Date.now() - lastSweepAt));
    sweepTimer = setTimeout(function(){ sweepTimer = null; sweep(); }, wait);
  }
  var css = '[class*="adsbygoogle"],ins.adsbygoogle,[id^="google_ads"],[id*="taboola"],[class*="taboola"],[id*="outbrain"],[class*="cookie-banner"],[id*="cookie-banner"],[class*="cookie-consent"],[id*="cookie-consent"],[class*="cc-window"],[class*="gdpr"],[id*="gdpr"]{display:none!important}';
  function addBaseCss(){ if (document.getElementById('tgv-base-style')) return; var s = document.createElement('style'); s.id = 'tgv-base-style'; s.textContent = css; (document.head || document.documentElement).appendChild(s); }
  try { addBaseCss(); } catch(e){}
  try { new MutationObserver(requestSweep).observe(document.documentElement, { childList: true, subtree: true }); } catch(e){}
  document.addEventListener('DOMContentLoaded', function(){ addBaseCss(); sweep(); });
  window.addEventListener('load', function(){ sweep(); setTimeout(requestSweep, 1500); });
  setInterval(function(){ if (Date.now() - lastSweepAt >= minGap()) sweep(); }, 2500);
})();
`;

/**
 * Script para el visor nativo de la APK.
 * mode 'player': quita publicidad y deja solo el reproductor a pantalla completa.
 * mode 'original': solo bloquea ventanas emergentes y scripts de publicidad conocidos.
 */
export function buildViewerScript(mode = 'player') {
  if (mode === 'original') {
    return `(function(){try{var n=function(){return null};window.open=n;Object.defineProperty(window,'open',{value:n,writable:false});}catch(e){}})();`;
  }
  return VIEWER_SCRIPT
    .replace('__FOCUS__', 'true')
    .replace('__AD__', JSON.stringify(AD_HOST_PATTERNS));
}
