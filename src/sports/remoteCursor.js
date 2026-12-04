// src/sports/remoteCursor.js
// Puntero para el mando a distancia en el reproductor web (iframe en la versión web y visor nativo en la APK).
//  · Flechas: mueven el puntero (acelera si se mantiene pulsada la flecha).
//  · OK corto: pulsa donde está el puntero.
//  · OK mantenido (~0,65 s): cambia a MODO DESPLAZAMIENTO, como el ratón de Fire TV. Las flechas desplazan la
//    web (para bajar a elegir la fuente, ver más partidos…). OK corto u OK mantenido vuelven al puntero.
//  · En modo puntero, empujar contra el borde superior/inferior también desplaza la web.
//  · Si no se mueve en 5 s, el puntero desaparece. La siguiente pulsación lo vuelve a mostrar (sin pulsar nada).
// El desplazamiento solo funciona en el visor nativo de la APK: una web de otro dominio dentro de un
// <iframe> no se puede desplazar desde fuera.
import { setCleanViewerCursor, scrollCleanViewer } from './cleanWebView.js';

const IDLE_HIDE_MS = 5000;
const LONG_PRESS_MS = 650;
const REPEAT_GAP_MS = 160;
// Desplazamiento más corto y sin solapes: con 320 px por pulsación y gestos encadenados cada ~50 ms
// (tecla mantenida) la página saltaba y era imposible pararse en la lista de canales bajo el vídeo.
const SCROLL_STEP = 130;
const EDGE_SCROLL_STEP = 90;
const GESTURE_MS = 300;          // lo que dura un arrastre simulado en CleanWebViewPlugin (10×16 ms + pausa)
const MAX_PENDING = 260;         // como mucho se acumulan dos pasos mientras termina el arrastre anterior
const EDGE_PX = 6;

/**
 * @param {object} o
 * @param {HTMLElement} o.playerEl   capa del reproductor (position: fixed; inset: 0)
 * @param {HTMLElement} o.cursorEl   puntero DOM (versión web / iframe)
 * @param {HTMLElement} [o.toastHost]  dónde se muestran los avisos (la barra superior: en la APK el visor
 *                                    nativo tapa el resto de la pantalla)
 * @param {() => boolean} o.isNativeActive  true si el visor nativo de la APK está abierto
 * @param {(c: {x:number,y:number}) => void} o.onClick  pulsación en la posición del puntero
 * @param {() => void} [o.onActivity]  cualquier pulsación (para mostrar la barra superior)
 */
export function createRemoteCursor({ playerEl, cursorEl, toastHost, isNativeActive, onClick, onActivity }) {
  const zoomNow = () => parseFloat(document.documentElement.style.zoom) || 1;
  // Píxeles CSS de la propia capa: con el zoom de Android TV (p. ej. 0,667 en Fire TV) window.innerWidth
  // no coincide con el tamaño de la página zoomeada.
  const areaW = () => playerEl?.clientWidth || Math.round(window.innerWidth / zoomNow());
  const areaH = () => playerEl?.clientHeight || Math.round(window.innerHeight / zoomNow());

  let x = Math.round(areaW() / 2);
  let y = Math.round(areaH() / 2);
  let speed = 28;
  let lastMove = 0;
  let hidden = false;
  let nativeShown = false;
  let scrollMode = false;
  let idleTimer = null;
  let toastTimer = null;
  let destroyed = false;

  // Avisos (modo, ayuda inicial) en la barra superior
  const toast = document.createElement('div');
  toast.className = 'remote-cursor-toast is-faded';
  toast.setAttribute('role', 'status');
  const host = toastHost || playerEl;
  if (host && getComputedStyle(host).position === 'static') host.style.position = 'relative';
  host?.appendChild(toast);
  const showToast = (text, ms = 2600) => {
    toast.textContent = text;
    toast.classList.remove('is-faded');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('is-faded'), ms);
  };

  const render = () => {
    if (destroyed) return;
    const native = isNativeActive();
    if (cursorEl) {
      cursorEl.style.display = native ? 'none' : '';
      cursorEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      cursorEl.classList.toggle('is-idle', hidden);
      cursorEl.classList.toggle('is-scroll', scrollMode);
    }
    // El visor nativo tapa el puntero DOM: se dibuja también encima del visor
    if (native && nativeShown) setCleanViewerCursor(x, y, !hidden, scrollMode);
  };

  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { hidden = true; render(); }, IDLE_HIDE_MS);
  };

  /** Devuelve true si el puntero estaba oculto (la pulsación solo sirve para mostrarlo). */
  const wake = () => {
    const wasHidden = hidden;
    hidden = false;
    nativeShown = true;
    armIdle();
    onActivity?.();
    return wasHidden;
  };

  // Un arrastre cada vez: lo pulsado mientras termina el anterior se suma (con tope) y sale después.
  let gestureUntil = 0;
  let pendingX = 0;
  let pendingY = 0;
  let gestureTimer = null;
  const clampPending = (v) => Math.max(-MAX_PENDING, Math.min(MAX_PENDING, v));
  const flushScroll = () => {
    gestureTimer = null;
    if (destroyed || (!pendingX && !pendingY)) return;
    const wait = gestureUntil - Date.now();
    if (wait > 0) { gestureTimer = setTimeout(flushScroll, wait); return; }
    const dx = pendingX, dy = pendingY;
    pendingX = 0; pendingY = 0;
    gestureUntil = Date.now() + GESTURE_MS;
    scrollCleanViewer(x, y, dx, dy);
  };
  const queueScroll = (dx, dy) => {
    pendingX = clampPending(pendingX + dx);
    pendingY = clampPending(pendingY + dy);
    if (!gestureTimer) flushScroll();
  };

  const scrollPage = (dx, dy) => {
    if (!isNativeActive()) {
      showToast('El desplazamiento solo funciona en la APK (la web está en otro dominio).');
      return;
    }
    queueScroll(dx, dy);
  };

  const move = (dx, dy) => {
    if (wake()) { render(); return; }
    if (scrollMode) {
      scrollPage(dx * SCROLL_STEP, dy * SCROLL_STEP);
      render();
      return;
    }
    const now = Date.now();
    speed = now - lastMove < 140 ? Math.min(speed + 3, 52) : 28;
    lastMove = now;
    const step = speed / zoomNow();
    const nx = Math.max(4, Math.min(areaW() - 4, x + dx * step));
    const ny = Math.max(4, Math.min(areaH() - 4, y + dy * step));
    // Ya pegado al borde superior/inferior y se sigue empujando: se desplaza la web
    if (dy && Math.abs(ny - y) < 1 && (ny <= 4 + EDGE_PX || ny >= areaH() - 4 - EDGE_PX) && isNativeActive()) {
      queueScroll(0, dy * EDGE_SCROLL_STEP);
    }
    x = nx;
    y = ny;
    render();
  };

  const setScrollMode = (on) => {
    scrollMode = on;
    showToast(on
      ? '↕ Modo desplazamiento: las flechas mueven la página. OK para volver al puntero.'
      : '➤ Modo puntero: las flechas mueven el puntero. Mantén OK para desplazar.');
    render();
  };

  const click = () => {
    if (wake()) { render(); return; }
    if (scrollMode) { setScrollMode(false); return; }
    if (cursorEl) {
      cursorEl.classList.add('is-clicking');
      setTimeout(() => cursorEl.classList.remove('is-clicking'), 180);
    }
    onClick?.({ x, y });
  };

  // ---- OK corto / mantenido ---------------------------------------------------------------------
  // Algunos mandos no envían keyup o no marcan e.repeat: se distingue por las repeticiones que llegan
  // mientras se mantiene (≈ cada 50 ms). Sin repeticiones ni keyup, al cumplirse el tiempo cuenta como corto.
  let okDownAt = 0;
  let okRepeats = 0;
  let okTimer = null;
  let lastOkEvent = 0;
  const selectDown = (e) => {
    const now = Date.now();
    const isRepeat = Boolean(e?.repeat) || now - lastOkEvent < REPEAT_GAP_MS;
    lastOkEvent = now;
    if (isRepeat) { if (okDownAt) okRepeats += 1; return; }
    if (okDownAt) return;
    okDownAt = now;
    okRepeats = 0;
    clearTimeout(okTimer);
    okTimer = setTimeout(() => {
      if (!okDownAt) return;
      okDownAt = 0;
      if (okRepeats > 0) {
        wake();
        setScrollMode(!scrollMode);
      } else {
        click();
      }
    }, LONG_PRESS_MS);
  };
  const selectUp = () => {
    if (!okDownAt) return;
    clearTimeout(okTimer);
    const held = Date.now() - okDownAt;
    okDownAt = 0;
    if (held >= LONG_PRESS_MS) { wake(); setScrollMode(!scrollMode); } else click();
  };

  render();
  armIdle();
  showToast('Flechas: mover el puntero · OK: pulsar · Mantén OK: desplazar la página', 6000);

  return {
    move,
    click,
    selectDown,
    selectUp,
    render,
    get x() { return x; },
    get y() { return y; },
    areaW,
    areaH,
    /** Recoloca el puntero en el centro (al abrir de nuevo el visor nativo). */
    center() { x = Math.round(areaW() / 2); y = Math.round(areaH() / 2); render(); },
    /** true si el puntero está sobre el elemento (con margen). */
    over(el, pad = 20) {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const pr = playerEl?.getBoundingClientRect?.();
      const vx = pr?.width ? pr.left + (x / areaW()) * pr.width : x;
      const vy = pr?.height ? pr.top + (y / areaH()) * pr.height : y;
      return vx >= r.left - pad && vx <= r.right + pad && vy >= r.top - pad && vy <= r.bottom + pad;
    },
    /** Coordenadas de pantalla (para elementFromPoint). */
    viewport() {
      const pr = playerEl?.getBoundingClientRect?.();
      if (!pr || !pr.width || !pr.height) return { x, y };
      return { x: pr.left + (x / areaW()) * pr.width, y: pr.top + (y / areaH()) * pr.height };
    },
    destroy() {
      destroyed = true;
      clearTimeout(idleTimer);
      clearTimeout(toastTimer);
      clearTimeout(okTimer);
      clearTimeout(gestureTimer);
      toast.remove();
    },
  };
}
