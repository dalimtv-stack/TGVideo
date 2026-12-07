// src/ui/libraryLoadScreen.js
/**
 * Pantalla de "Preparando tu videoteca" para cuando el equipo aún no tiene la biblioteca guardada
 * (instalación nueva, caché borrada). Sustituye al spinner con un texto suelto: dice qué está
 * pasando, cuánto falta y que solo ocurre la primera vez, para que no parezca que la app se ha colgado.
 * Solo se espera aquí a leer los canales; TMDB y las carátulas siguen en segundo plano con la Home ya abierta.
 * No toca Telegram ni la biblioteca: solo pinta y actualiza la pantalla.
 */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STYLE_ID = 'lib-load-style';
const CSS = `
.lib-load { gap: 0.9rem; text-align: center; padding: 2rem; box-sizing: border-box; }
.lib-load-title { margin: 0.4rem 0 0; font-size: clamp(1.2rem, 2.6vw, 2rem); font-weight: 800; }
.lib-load-status { margin: 0; opacity: 0.9; min-height: 1.4em; font-size: clamp(0.95rem, 1.6vw, 1.25rem); }
.lib-load-bar { width: min(28rem, 80vw); height: 0.45rem; border-radius: 999px; background: rgba(255,255,255,0.12); overflow: hidden; }
.lib-load-bar > i { display: block; height: 100%; width: 0%; background: #38bdf8; border-radius: inherit; transition: width 0.3s ease; }
.lib-load-note { margin: 0.6rem 0 0; max-width: 34rem; font-size: clamp(0.8rem, 1.3vw, 1rem); opacity: 0.6; line-height: 1.45; }
`;

function ensureStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);
}

/**
 * @param {HTMLElement} app contenedor principal
 * @param {{ firstRun?: boolean, status?: string }} opts firstRun: el equipo no tenía biblioteca guardada
 */
export function showLibraryLoadScreen(app, { firstRun = true, status = 'Conectando con tus canales…' } = {}) {
  if (!app) return;
  ensureStyle();
  const note = firstRun
    ? 'Es la primera vez en este equipo: estoy leyendo tus canales de Telegram. Cuando termine verás tu biblioteca; las portadas y fichas que falten se irán completando mientras navegas. La próxima vez arrancará al instante.'
    : 'Estoy leyendo tus canales de Telegram. Las portadas y fichas que falten se irán completando mientras navegas.';
  app.innerHTML = `
    <div class="screen center lib-load" role="status" aria-live="polite">
      <div class="loader"></div>
      <h2 class="lib-load-title">${firstRun ? 'Preparando tu videoteca' : 'Actualizando tu videoteca'}</h2>
      <p class="lib-load-status">${esc(status)}</p>
      <div class="lib-load-bar" hidden><i></i></div>
      <p class="lib-load-note">${esc(note)}</p>
    </div>`;
  if (typeof window !== 'undefined') window.scrollTo(0, 0);
}

/** Actualiza el texto y la barra. Devuelve false si la pantalla ya no está (el llamador decide qué hacer). */
export function updateLibraryLoadScreen(text, done = null, total = null) {
  if (typeof document === 'undefined') return false;
  const screen = document.querySelector('.lib-load');
  if (!screen) return false;
  const statusEl = screen.querySelector('.lib-load-status');
  if (statusEl && text) statusEl.textContent = text;
  const bar = screen.querySelector('.lib-load-bar');
  if (bar && Number(total) > 0) {
    bar.hidden = false;
    const pct = Math.max(0, Math.min(100, (Number(done) / Number(total)) * 100));
    const fill = bar.querySelector('i');
    if (fill) fill.style.width = `${pct}%`;
  }
  return true;
}
