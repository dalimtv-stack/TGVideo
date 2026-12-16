// src/ui/startupSplash.js
/**
 * Pantalla de carga al abrir un perfil (estilo plataformas de streaming): avatar con un anillo
 * animado, nombre y un texto de estado. Es una capa fija sobre todo, FUERA de #app, de modo que la
 * Home se pinta debajo sin verse y aparece de golpe cuando sus primeras portadas ya están cargadas.
 *
 * Funciona igual en Web y APK y con cualquier skin: los colores salen de variables CSS
 * (--splash-bg, --splash-accent, --splash-text) que una skin puede redefinir sobre .tg-splash.
 * Mientras está visible se ignoran las teclas del mando para no mover el foco de la Home oculta.
 * No toca Telegram ni la biblioteca.
 */

const STYLE_ID = 'tg-splash-style';
const SPLASH_ID = 'tg-splash';
const AUTO_HIDE_MS = 20000;
const IMAGE_WAIT_MS = 1500;
const FADE_MS = 320;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CSS = `
.tg-splash { --splash-bg: radial-gradient(ellipse at 50% 38%, #1b2233 0%, #0b0d12 62%, #050608 100%); --splash-accent: #38bdf8; --splash-text: #f1f5f9;
  position: fixed; inset: 0; z-index: 2147483000; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 1.1rem; background: var(--splash-bg); color: var(--splash-text); opacity: 1; transition: opacity ${FADE_MS}ms ease; pointer-events: all; }
.tg-splash.is-leaving { opacity: 0; }
.tg-splash-ring { position: relative; width: clamp(7rem, 16vmin, 11rem); height: clamp(7rem, 16vmin, 11rem); display: grid; place-items: center; }
.tg-splash-ring::before { content: ''; position: absolute; inset: -0.55rem; border-radius: 50%;
  background: conic-gradient(from 0deg, transparent 0 55%, var(--splash-accent) 100%);
  -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 4px), #000 calc(100% - 3px));
  mask: radial-gradient(farthest-side, transparent calc(100% - 4px), #000 calc(100% - 3px));
  animation: tg-splash-spin 1.1s linear infinite; }
.tg-splash-avatar { width: 100%; height: 100%; border-radius: 50%; overflow: hidden; background: #2a3142; display: grid; place-items: center;
  font-size: clamp(2.6rem, 7vmin, 4.4rem); font-weight: 700; animation: tg-splash-breathe 2.4s ease-in-out infinite; }
.tg-splash-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.tg-splash-name { margin: 0.4rem 0 0; font-size: clamp(1.3rem, 3vmin, 2rem); font-weight: 800; letter-spacing: 0.01em; }
.tg-splash-status { margin: 0; min-height: 1.4em; font-size: clamp(0.9rem, 1.8vmin, 1.15rem); opacity: 0.7; }
.tg-splash-brand { position: absolute; bottom: 6vh; font-size: clamp(0.85rem, 1.6vmin, 1rem); font-weight: 800; letter-spacing: 0.35em; opacity: 0.35; }
.tg-splash-bar { width: min(14rem, 50vw); height: 3px; border-radius: 3px; overflow: hidden; background: rgba(255,255,255,0.1); }
.tg-splash-bar > i { display: block; width: 40%; height: 100%; border-radius: inherit; background: var(--splash-accent); animation: tg-splash-slide 1.3s ease-in-out infinite; }
@keyframes tg-splash-spin { to { transform: rotate(360deg); } }
@keyframes tg-splash-breathe { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.04); } }
@keyframes tg-splash-slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(260%); } }
@media (prefers-reduced-motion: reduce) { .tg-splash-ring::before, .tg-splash-avatar, .tg-splash-bar > i { animation: none; } }
`;

let autoHideTimer = null;
let hiding = null;

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);
}

// Mientras se ve la pantalla de carga, el mando no mueve nada por debajo
function swallowKeys(e) {
  if (!document.getElementById(SPLASH_ID)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

/** true si la pantalla de carga está en pantalla (y no saliendo). */
export function isStartupSplashVisible() {
  const el = typeof document !== 'undefined' ? document.getElementById(SPLASH_ID) : null;
  return !!el && !el.classList.contains('is-leaving');
}

/**
 * Muestra la pantalla de carga. avatarHtml: HTML ya escapado del avatar (settings.profileAvatar).
 */
export function showStartupSplash({ name = '', avatarHtml = '', status = 'Cargando…' } = {}) {
  if (typeof document === 'undefined') return;
  ensureStyle();
  hiding = null;
  document.getElementById(SPLASH_ID)?.remove();
  const el = document.createElement('div');
  el.id = SPLASH_ID;
  el.className = 'tg-splash';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.innerHTML = `
    <div class="tg-splash-ring"><div class="tg-splash-avatar">${avatarHtml || esc(String(name || '?')[0].toUpperCase())}</div></div>
    <h2 class="tg-splash-name">${esc(name)}</h2>
    <div class="tg-splash-bar"><i></i></div>
    <p class="tg-splash-status">${esc(status)}</p>
    <div class="tg-splash-brand">TGVIDEO</div>`;
  document.body.append(el);
  document.addEventListener('keydown', swallowKeys, true);
  clearTimeout(autoHideTimer);
  autoHideTimer = setTimeout(() => hideStartupSplash({ immediate: true }), AUTO_HIDE_MS);
}

/** Cambia el texto de estado (no hace nada si ya no está). */
export function updateStartupSplash(text) {
  const st = typeof document !== 'undefined' ? document.querySelector(`#${SPLASH_ID} .tg-splash-status`) : null;
  if (st && text) st.textContent = text;
}

// Portadas de #app que caen dentro de la pantalla y aún no han terminado de cargar
function pendingVisibleImages() {
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  return [...document.querySelectorAll('#app img')].filter(img => {
    if (img.complete || !img.getAttribute('src')) return false;
    const r = img.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
  });
}

function waitImages(maxMs) {
  const imgs = pendingVisibleImages();
  if (!imgs.length) return Promise.resolve();
  return Promise.race([
    Promise.all(imgs.map(img => new Promise(r => { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }); }))),
    new Promise(r => setTimeout(r, maxMs)),
  ]);
}

/**
 * Quita la pantalla de carga. Por defecto espera (máx. 1,5 s) a que las portadas visibles de la
 * Home pintada debajo terminen de cargar y la desvanece. immediate: la quita ya (p. ej. para
 * mostrar la pantalla de primera carga de la videoteca o un error).
 */
export function hideStartupSplash({ immediate = false, maxWaitMs = IMAGE_WAIT_MS } = {}) {
  if (typeof document === 'undefined') return Promise.resolve();
  const el = document.getElementById(SPLASH_ID);
  if (!el) return Promise.resolve();
  if (immediate) {
    clearTimeout(autoHideTimer);
    document.removeEventListener('keydown', swallowKeys, true);
    el.remove();
    hiding = null;
    return Promise.resolve();
  }
  if (hiding) return hiding;
  hiding = (async () => {
    // Dos fotogramas: la Home ya está en el DOM y con tamaños calculados
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await waitImages(maxWaitMs);
    if (!el.isConnected) return;
    el.classList.add('is-leaving');
    document.removeEventListener('keydown', swallowKeys, true);
    await new Promise(r => setTimeout(r, FADE_MS));
    clearTimeout(autoHideTimer);
    el.remove();
    hiding = null;
  })();
  return hiding;
}
