// src/sports/livePlayer.js
// Reproductor de directos por URL (HLS .m3u8, vídeo directo o reproductor web embebido) para la sección Eventos.
// APK: ExoPlayer nativo (Media3 + HLS). Web: <video> con hls.js.
// Webs de retransmisión (mime iframe/text/html) en el APK: primero se intenta extraer la señal real con un
// WebView oculto (StreamSniffer) y reproducirla con ExoPlayer a pantalla completa y con el mando.
// Solo si no se encuentra señal se usa como último recurso el <iframe> con un puntero virtual en pantalla
// manejado con el mando a distancia (D-Pad) para pulsar Play / Pantalla completa, y solo el botón VOLVER.
import { registerPlayerController, unregisterPlayerController } from '../ui/dpad.js';
import { keepScreenOn } from '../player/wakeLock.js';
import { isSnifferAvailable, resolveStream, cancelSniffer } from './streamSniffer.js';
import { prepareCleanPage, findPlayerEmbedUrl } from './adShield.js';
import { fetchPageHtml } from './webExtractor.js';
import { checkFrameable, probeLink } from './frameCheck.js';
import { isCleanViewerAvailable, openCleanViewer, closeCleanViewer, setCleanViewerTop, tapCleanViewer, goBackCleanViewer, setCleanViewerReference } from './cleanWebView.js';
import { createRemoteCursor } from './remoteCursor.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

const START_TIMEOUT_MS = 20000;
const CLEAN_TIMEOUT_MS = 14000;
// Reproductores oficiales que no llevan capas de publicidad propias: se cargan tal cual.
const TRUSTED_EMBED_RE = /(^|\.)(youtube(-nocookie)?\.com|youtu\.be|twitch\.tv|vimeo\.com|dailymotion\.com)$/i;

function isTrustedEmbed(url) {
  try { return TRUSTED_EMBED_RE.test(new URL(url).hostname); } catch (_) { return false; }
}

// Modo de carga de webs recordado:
//  'player'   → Solo reproductor (por defecto): si la web envuelve un reproductor embebido se carga
//               solo ese reproductor con su origen real; si no, la web original. Popups bloqueados.
//  'original' → Web original tal cual (popups y redirecciones bloqueados por el sandbox).
//  'strong'   → Limpieza fuerte (experimental): HTML reescrito en iframe aislado. Puede romper webs.
const WEB_MODES = ['player', 'original', 'strong'];
const WEB_MODE_LABEL = { player: '🎯 Solo reproductor', original: '🌐 Web original', strong: '🧹 Limpieza fuerte' };
const WEB_MODE_BADGE = { player: '● SOLO REPRODUCTOR', original: '● WEB ORIGINAL', strong: '● LIMPIEZA FUERTE' };
function getWebModePref() {
  try {
    const v = localStorage.getItem('tgv_live_web_mode');
    return WEB_MODES.includes(v) ? v : 'player';
  } catch (_) { return 'player'; }
}
function setWebModePref(mode) {
  try { localStorage.setItem('tgv_live_web_mode', mode); } catch (_) {}
}
const SNIFF_TIMEOUT_MS = 9000;
// Webs donde el detector de señal ya falló: durante unas horas se abren directamente, sin esperar.
const SNIFF_MEMORY_KEY = 'tgv_live_sniff_hosts_v1';
const SNIFF_FAIL_TTL_MS = 12 * 60 * 60 * 1000;

function hostKey(url) {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const p = h.split('.');
    return p.length > 2 ? p.slice(-2).join('.') : h;
  } catch (_) { return ''; }
}
function readSniffMemory() {
  try { return JSON.parse(localStorage.getItem(SNIFF_MEMORY_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function rememberSniff(url, ok) {
  const k = hostKey(url);
  if (!k) return;
  const mem = readSniffMemory();
  mem[k] = { ok: Boolean(ok), at: Date.now() };
  // Se guardan como mucho 200 webs (las más recientes)
  const entries = Object.entries(mem).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
  try { localStorage.setItem(SNIFF_MEMORY_KEY, JSON.stringify(Object.fromEntries(entries))); } catch (_) {}
}
/** 'ok' | 'failed' | '' según lo que pasó la última vez con esta web. */
function sniffHistory(url) {
  const e = readSniffMemory()[hostKey(url)];
  if (!e) return '';
  if (e.ok) return 'ok';
  return Date.now() - e.at < SNIFF_FAIL_TTL_MS ? 'failed' : '';
}

/**
 * ¿Merece la pena buscar la señal directa con el WebView oculto?
 * No si la web ya falló hace poco o si la página no tiene ningún indicio de reproductor (ni <video>,
 * ni hls.js/JW Player/…, ni .m3u8, ni iframes): antes se esperaba siempre ~15 s para nada.
 */
function shouldSniff(url, probe) {
  const past = sniffHistory(url);
  if (past === 'ok') return true;
  if (past === 'failed') return false;
  if (probe?.kind === 'html' && probe.hints && !probe.hints.video && !probe.hints.iframe) return false;
  return true;
}

/**
 * Fase previa para webs de retransmisión: busca la señal real con el WebView oculto nativo.
 * Muestra una pantalla mínima "Buscando señal…" con botón Atrás operativo con el mando.
 * Devuelve { status: 'ok', stream } | { status: 'failed', message } | { status: 'closed' }.
 */
function sniffPhase({ url, title, subtitle, mount }) {
  mount.innerHTML = `
    <div class="player live-player player-sniffing" style="background:#000">
      <div class="live-player-osd" id="live-osd">
        <div class="live-player-top">
          <button class="player-osd-back-btn live-player-back-btn" id="pl-btn-back" data-focusable title="Volver a la agenda (Atrás)"><span class="live-player-back-icon">←</span><span class="live-player-back-label">VOLVER</span></button>
          <div class="live-player-titles">
            <div class="live-player-title">${esc(title)}</div>
            ${subtitle ? `<div class="live-player-subtitle">${esc(subtitle)}</div>` : ''}
          </div>
          <button type="button" class="player-osd-action-btn" id="pl-btn-skip" data-focusable title="Abrir la web sin esperar">Abrir la web ›</button>
          <span class="live-player-badge is-web">● BUSCANDO SEÑAL</span>
        </div>
        <div class="live-player-status" id="live-status">Buscando la señal del directo… (unos segundos)</div>
      </div>
    </div>`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      unregisterPlayerController();
      resolve(result);
    };
    const abort = () => {
      cancelSniffer();
      finish({ status: 'closed' });
    };

    // Saltar la búsqueda: se abre la web directamente (no cuenta como fallo de la web)
    const skip = () => {
      cancelSniffer();
      finish({ status: 'skipped' });
    };
    const backBtn = mount.querySelector('#pl-btn-back');
    const skipBtn = mount.querySelector('#pl-btn-skip');
    const toggle = () => ((document.activeElement === skipBtn ? backBtn : skipBtn) || backBtn)?.focus();
    registerPlayerController({
      close: abort,
      onLeft: toggle,
      onRight: toggle,
      onSelect: () => (document.activeElement === skipBtn ? skip() : abort()),
      onPlayPause: skip,
    });
    if (backBtn) backBtn.onclick = abort;
    if (skipBtn) {
      skipBtn.onclick = skip;
      skipBtn.focus();
    } else backBtn?.focus();

    resolveStream({ url, timeoutMs: SNIFF_TIMEOUT_MS })
      .then((stream) => finish({ status: 'ok', stream }))
      // (si el usuario ya saltó o cerró, finish no hace nada)
      .catch((err) => {
        if (err?.code === 'CANCELLED') finish({ status: 'closed' });
        else finish({ status: 'failed', message: err?.message || 'No se encontró señal' });
      });
  });
}

// Política de Referer del documento mientras se reproduce un directo en la web (ver noReferrer()).
let referrerMeta = null;
let referrerPrev = null;
function noReferrer() {
  if (typeof document === 'undefined' || referrerMeta) return;
  const existing = document.querySelector('meta[name="referrer"]');
  referrerPrev = existing ? existing.getAttribute('content') : null;
  referrerMeta = existing || document.createElement('meta');
  referrerMeta.setAttribute('name', 'referrer');
  referrerMeta.setAttribute('content', 'no-referrer');
  if (!existing) document.head.appendChild(referrerMeta);
}
function restoreReferrer() {
  if (!referrerMeta) return;
  if (referrerPrev === null) referrerMeta.remove();
  else referrerMeta.setAttribute('content', referrerPrev);
  referrerMeta = null;
  referrerPrev = null;
}

/**
 * Reproduce una URL en directo dentro de `mount`.
 * - headers: cabeceras HTTP (Referer, Origin, User-Agent, Cookie) para ExoPlayer (señal capturada).
 * - skipSniff: no intentar extraer la señal con el WebView oculto (uso interno).
 * - onClose(): el usuario cierra el reproductor.
 * - onError(message): fallo al arrancar o durante la reproducción (permite probar otro enlace).
 * Devuelve una función close().
 */
export async function playLiveUrl({ url, mime = '', headers = null, skipSniff = false, title = 'Directo', subtitle = '', mount, onClose, onError, pageUrl = '' }) {
  if (!mount) mount = document.getElementById('app');
  // pageUrl: la web original del evento. `url` puede ser ya el reproductor embebido que se extrajo de ella;
  // "Web original" y "Limpieza fuerte" deben cargar SIEMPRE la web original, no el embed.
  let webUrl = pageUrl && /^https?:\/\//i.test(pageUrl) ? pageUrl : url;
  const isIframe = mime === 'iframe' || mime === 'text/html';
  const ExoPlayerPlugin = window.Capacitor?.Plugins?.ExoPlayerPlugin;
  const useExo = !isIframe && isNativeAndroid() && Boolean(ExoPlayerPlugin);

  // Webs: primero se resuelve el acortador (cutt.ly…) y se mira qué hay detrás (resultado en caché).
  // El visor nativo y el detector bloquean los saltos automáticos a otro dominio: con la dirección del
  // acortador se quedaban en negro. Si detrás hay un directo .m3u8 o un vídeo, se reproduce tal cual.
  let probe = null;
  if (isIframe && !isTrustedEmbed(url)) {
    if (!mount.innerHTML.trim()) mount.innerHTML = '<div class="player live-player" style="background:#000"></div>';
    probe = await probeLink(webUrl).catch(() => null);
    if (probe?.finalUrl && /^https?:\/\//i.test(probe.finalUrl) && probe.finalUrl !== webUrl) {
      if (url === webUrl) url = probe.finalUrl;
      webUrl = probe.finalUrl;
    }
    if (probe?.kind === 'hls' || probe?.kind === 'video') {
      return playLiveUrl({
        url: probe.finalUrl || url,
        mime: probe.kind === 'hls' ? 'application/x-mpegURL' : 'video/mp4',
        headers,
        skipSniff: true,
        title, subtitle, mount, onClose, onError,
      });
    }
  }

  // Webs de retransmisión en el APK: extraer primero la señal real (sin web visible, sin anuncios)
  let sniffFailed = false;
  // (los reproductores oficiales —YouTube, Twitch, Dailymotion— se cargan tal cual, sin rastrear)
  if (isIframe && !skipSniff && !isTrustedEmbed(url) && isNativeAndroid() && ExoPlayerPlugin && isSnifferAvailable()
    && shouldSniff(webUrl, probe)) {
    const result = await sniffPhase({ url: webUrl, title, subtitle, mount });
    if (result.status === 'ok') rememberSniff(webUrl, true);
    else if (result.status === 'failed') rememberSniff(webUrl, false);
    if (result.status === 'closed') {
      mount.innerHTML = '';
      onClose?.();
      return () => {};
    }
    if (result.status === 'ok') {
      return playLiveUrl({
        url: result.stream.url,
        mime: result.stream.mime || 'application/x-mpegURL',
        headers: result.stream.headers,
        skipSniff: true,
        title,
        subtitle,
        mount,
        onClose,
        onError,
      });
    }
    if (result.status === 'failed') {
      console.warn('[livePlayer] Sin señal directa, se usa el reproductor web:', result.message);
      sniffFailed = true;
    }
  }

  let closed = false;
  let started = false;
  let isPlaying = false;
  let startTimer = null;
  let osdTimer = null;
  let hls = null;
  let originalWindowOpen = null;
  const listeners = [];
  const cleanupExtras = [];
  // APK: visor nativo limpio (limpia la web por dentro, iframes incluidos). Requiere la APK nueva.
  const useNativeViewer = isIframe && !isTrustedEmbed(url) && isCleanViewerAvailable();
  let nativeViewerActive = false;

  // Bloqueo estricto de ventanas emergentes / popups en el contexto de la aplicación
  if (isIframe && typeof window !== 'undefined') {
    originalWindowOpen = window.open;
    window.open = (targetUrl, targetName) => {
      console.warn('[livePlayer] Ventana emergente bloqueada:', targetUrl || targetName);
      return null;
    };
  }

  mount.innerHTML = `
    <div class="player live-player ${isIframe ? 'player-iframe' : (useExo ? 'player-exoplayer' : 'player-native')}">
      ${isIframe
        ? `<div class="live-player-iframe-viewport" id="live-iframe-viewport">
            <iframe
              class="live-player-video live-player-iframe"
              id="live-iframe"
              sandbox="allow-scripts allow-same-origin allow-forms"
              allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
              allowfullscreen
              tabindex="-1"
            ></iframe>
           </div>
           <div class="virtual-cursor" id="virtual-cursor">
             <div class="virtual-cursor-ring"></div>
             <div class="virtual-cursor-dot"></div>
           </div>`
        : (useExo ? '' : '<video class="live-player-video" id="live-video" playsinline autoplay></video>')
      }
      <div class="live-player-osd" id="live-osd">
        <div class="live-player-top">
          <button class="player-osd-back-btn live-player-back-btn" id="pl-btn-back" data-focusable title="Volver a la agenda (Atrás)"><span class="live-player-back-icon">←</span><span class="live-player-back-label">VOLVER</span></button>
          <div class="live-player-titles">
            <div class="live-player-title">${esc(title)}</div>
            ${subtitle ? `<div class="live-player-subtitle">${esc(subtitle)}</div>` : ''}
          </div>
          ${isIframe && !isTrustedEmbed(url) ? '<button type="button" class="player-osd-action-btn" id="pl-btn-clean" data-focusable title="Cambiar modo: solo reproductor / web original / limpieza fuerte">🎯 Solo reproductor</button><button type="button" class="player-osd-action-btn" id="pl-btn-webback" data-focusable style="display:none" title="Volver a la página anterior de la web">⟵ Página anterior</button>' : ''}
          ${isIframe && !isNativeAndroid() ? '<button type="button" class="player-osd-action-btn" id="pl-btn-external" data-focusable title="Abrir la web en una pestaña nueva del navegador">↗ Abrir en navegador</button>' : ''}
          <span class="live-player-badge ${isIframe ? 'is-web' : ''}" id="live-badge">${isIframe ? '● REPRODUCTOR WEB' : '● EN DIRECTO'}</span>
        </div>
        <div class="live-player-status" id="live-status">Conectando…</div>
      </div>
    </div>`;

  const osd = mount.querySelector('#live-osd');
  const statusEl = mount.querySelector('#live-status');

  const setStatus = (txt) => {
    if (!statusEl) return;
    statusEl.textContent = txt || '';
    statusEl.style.display = txt ? 'block' : 'none';
  };

  const showOsd = () => {
    osd?.classList.remove('is-hidden');
    clearTimeout(osdTimer);
    // En modo iframe web, mantenemos la barra superior visible para no quedar atrapados
    if (!isIframe) {
      osdTimer = setTimeout(() => {
        if (started) osd?.classList.add('is-hidden');
      }, 4500);
    }
  };

  if (useExo) {
    document.documentElement.classList.add('exoplayer-active');
    document.body.classList.add('exoplayer-active');
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
  }

  const cleanup = async () => {
    clearTimeout(startTimer);
    clearTimeout(osdTimer);
    unregisterPlayerController();
    keepScreenOn(false);
    for (const fn of cleanupExtras.splice(0)) { try { fn(); } catch (_) {} }

    if (originalWindowOpen && typeof window !== 'undefined') {
      window.open = originalWindowOpen;
      originalWindowOpen = null;
    }

    if (useExo) {
      for (const l of listeners) { try { await l?.remove?.(); } catch (_) {} }
      await ExoPlayerPlugin.stop().catch(() => {});
      document.documentElement.classList.remove('exoplayer-active');
      document.body.classList.remove('exoplayer-active');
      document.documentElement.style.backgroundColor = '';
      document.body.style.backgroundColor = '';
    } else if (isIframe) {
      if (nativeViewerActive) { nativeViewerActive = false; await closeCleanViewer(); }
      const ifr = mount.querySelector('#live-iframe');
      if (ifr) {
        try { ifr.removeAttribute('srcdoc'); ifr.src = 'about:blank'; } catch (_) {}
      }
    } else {
      restoreReferrer();
      try { hls?.destroy(); } catch (_) {}
      const v = mount.querySelector('#live-video');
      if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {} }
    }
    mount.innerHTML = '';
  };

  const fail = async (message) => {
    if (closed) return;
    closed = true;
    await cleanup();
    onError?.(message || 'No se pudo reproducir el enlace');
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    await cleanup();
    onClose?.();
  };

  const togglePlay = () => {
    if (useExo) ExoPlayerPlugin.togglePlay();
    else if (!isIframe) {
      const v = mount.querySelector('#live-video');
      if (v) (v.paused ? v.play() : v.pause())?.catch?.(() => {});
    }
    showOsd();
  };

  // Navegación con mando a distancia (D-Pad): puntero, OK corto = pulsar, OK mantenido = desplazar
  let cursor = null;
  if (isIframe) {
    const backBtn = mount.querySelector('#pl-btn-back');
    cursor = createRemoteCursor({
      playerEl: mount.querySelector('.live-player'),
      cursorEl: mount.querySelector('#virtual-cursor'),
      toastHost: mount.querySelector('.live-player-top'),
      isNativeActive: () => nativeViewerActive,
      onActivity: () => showOsd(),
      onClick: ({ x, y }) => {
        // 1. Botones de la barra superior (VOLVER, página anterior, modo)
        if (cursor.over(backBtn)) { close(); return; }
        const webBackEl = mount.querySelector('#pl-btn-webback');
        if (webBackEl && webBackEl.style.display !== 'none' && cursor.over(webBackEl)) { webBackEl.click(); return; }
        const cleanBtnEl = mount.querySelector('#pl-btn-clean');
        if (cursor.over(cleanBtnEl)) { cleanBtnEl.click(); return; }
        // 2. Visor nativo limpio (APK): toque táctil real, llega también a iframes de otros dominios
        if (nativeViewerActive) { tapCleanViewer(x, y); return; }
        // 3. APK con iframe: simular toque físico en pantalla (Play / Pantalla completa)
        if (isNativeAndroid() && ExoPlayerPlugin?.simulateClick) {
          ExoPlayerPlugin.simulateClick({
            normalizedX: x / cursor.areaW(),
            normalizedY: y / cursor.areaH(),
            x,
            y,
          }).catch?.(() => {});
        }
        // 4. Fallback web / DOM
        try {
          const v = cursor.viewport();
          const cursorEl = mount.querySelector('#virtual-cursor');
          const el = document.elementFromPoint(v.x, v.y);
          if (el && el !== cursorEl && !cursorEl?.contains(el)) el.click?.();
        } catch (_) {}
      },
    });
    cleanupExtras.push(() => cursor?.destroy());

    registerPlayerController({
      close,
      onLeft: () => cursor.move(-1, 0),
      onRight: () => cursor.move(1, 0),
      onUp: () => cursor.move(0, -1),
      onDown: () => cursor.move(0, 1),
      onSelect: () => cursor.click(),
      // OK mantenido → modo desplazamiento (dpad.js manda keydown y keyup de OK)
      onSelectDown: (e) => cursor.selectDown(e),
      onSelectUp: () => cursor.selectUp(),
      onPlayPause: () => cursor.click(),
      onMenu: () => mount.querySelector('#pl-btn-clean')?.click(),
    });
  } else {
    registerPlayerController({
      close,
      onPlayPause: togglePlay,
      onSelect: togglePlay,
      onUp: showOsd,
      onDown: showOsd,
      onLeft: showOsd,
      onRight: showOsd,
      onForward: showOsd,
      onRewind: showOsd,
    });
  }

  mount.querySelector('#pl-btn-back').onclick = close;
  mount.addEventListener('pointermove', showOsd, { passive: true });

  startTimer = setTimeout(() => {
    if (!started) fail('El directo no respondió a tiempo');
  }, isIframe ? START_TIMEOUT_MS + CLEAN_TIMEOUT_MS : START_TIMEOUT_MS);

  const markStarted = () => {
    if (started || closed) return;
    started = true;
    clearTimeout(startTimer);
    setStatus('');
    showOsd();
  };

  keepScreenOn(true);

  // Reproductor embebido mediante <iframe>
  if (isIframe) {
    const ifr = mount.querySelector('#live-iframe');
    const viewport = mount.querySelector('#live-iframe-viewport');
    const topBar = mount.querySelector('.live-player-top');
    const cleanBtn = mount.querySelector('#pl-btn-clean');
    const badge = mount.querySelector('#live-badge');

    // La web empieza debajo de la barra superior (incluida la zona del notch en iPhone)
    const fitViewport = () => {
      if (!viewport || !topBar) return;
      const top = Math.ceil(topBar.getBoundingClientRect().bottom);
      viewport.style.top = `${top}px`;
      if (nativeViewerActive) setCleanViewerTop(top);
    };
    fitViewport();
    let ro = null;
    try { ro = new ResizeObserver(fitViewport); ro.observe(topBar); } catch (_) {}
    window.addEventListener('resize', fitViewport);
    window.addEventListener('orientationchange', fitViewport);
    cleanupExtras.push(() => {
      try { ro?.disconnect(); } catch (_) {}
      window.removeEventListener('resize', fitViewport);
      window.removeEventListener('orientationchange', fitViewport);
    });

    if (ifr) {
      ifr.addEventListener('load', () => {
        if (!ifr.getAttribute('src') && !ifr.hasAttribute('srcdoc')) return;
        isPlaying = true;
        markStarted();
      });
    }

    // ---- APK: visor nativo limpio ----------------------------------------------------------
    if (useNativeViewer) {
      const APK_MODES = ['player', 'original'];
      let apkMode = getWebModePref() === 'original' ? 'original' : 'player';
      let removeLoaded = null;
      cleanupExtras.push(() => { try { removeLoaded?.(); } catch (_) {} });
      if (viewport) viewport.style.visibility = 'hidden';
      const nativeBackBtn = mount.querySelector('#pl-btn-webback');
      if (nativeBackBtn) {
        nativeBackBtn.onclick = async (e) => {
          e?.preventDefault?.();
          const ok = await goBackCleanViewer();
          if (!ok) nativeBackBtn.style.display = 'none';
        };
      }

      let nativeOpenedAt = 0;
      const openNative = async (mode) => {
        apkMode = mode;
        nativeOpenedAt = Date.now();
        started = false;
        if (cleanBtn) cleanBtn.textContent = WEB_MODE_LABEL[mode];
        if (badge) badge.textContent = WEB_MODE_BADGE[mode];
        setStatus(mode === 'player' ? 'Cargando la web sin publicidad (solo reproductor)…' : 'Cargando la web original…');
        try { removeLoaded?.(); } catch (_) {}
        try {
          // Referencia a pantalla completa para convertir medidas de la app en píxeles nativos
          // (con zoom de Android TV la barra superior quedaba tapada: OSD cortado)
          setCleanViewerReference(mount.querySelector('.live-player'));
          const top = topBar ? Math.ceil(topBar.getBoundingClientRect().bottom) : 0;
          removeLoaded = await openCleanViewer({
            url: webUrl,
            top,
            mode,
            onLoaded: () => { isPlaying = true; markStarted(); },
            // "Página anterior" del propio visor (p. ej. tras pulsar el botón que abre el reproductor externo)
            onNavigated: (ev) => {
              if (nativeBackBtn) nativeBackBtn.style.display = ev?.canGoBack ? '' : 'none';
              // La web se ha vaciado sola (protección anti-bots o redirección bloqueada): se avisa
              if (/^about:blank/i.test(ev?.url || '') && !closed && Date.now() - nativeOpenedAt > 3000) {
                setStatus('La web se ha cerrado sola (puede tener protección contra apps). Prueba otro enlace o ábrela en el navegador.');
              }
            },
          });
          if (closed) { await closeCleanViewer(); return false; }
          nativeViewerActive = true;
          // Reajuste cuando la barra ya tiene su tamaño definitivo (fuentes y safe-area cargadas)
          setTimeout(() => { if (!closed) fitViewport(); }, 300);
          setTimeout(() => { if (!closed) fitViewport(); }, 1200);
          if (nativeBackBtn) nativeBackBtn.style.display = 'none';
          cursor?.center();
          return true;
        } catch (err) {
          console.warn('[livePlayer] Visor limpio no disponible, se usa el iframe:', err);
          return false;
        }
      };

      if (cleanBtn) {
        cleanBtn.title = 'Cambiar modo: solo reproductor / web original';
        cleanBtn.onclick = () => {
          const next = APK_MODES[(APK_MODES.indexOf(apkMode) + 1) % APK_MODES.length];
          setWebModePref(next);
          openNative(next);
        };
      }

      if (sniffFailed) setStatus('No se pudo extraer la señal directa. Abriendo la web sin publicidad…');
      const ok = await openNative(apkMode);
      if (closed) return close;
      if (ok) {
        setTimeout(() => { if (!started && !closed) { isPlaying = true; markStarted(); } }, 6000);
        return close;
      }
      // Si el visor nativo falla, se sigue con el iframe de siempre
      if (viewport) viewport.style.visibility = '';
    }

    const SAFE_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-presentation';
    // Modo pedido por el usuario. Se mantiene aunque una web no admita ese modo y se muestre otra cosa,
    // para que el botón siga rotando player → original → strong → player (antes se quedaba en "original").
    let currentMode = 'original';
    let loadSeq = 0;
    // Web final (tras acortadores como cutt.ly) y si prohíbe mostrarse en un iframe
    let targetUrl = webUrl;
    let frameBlocked = false;
    let frameReason = '';

    const removeBlockedPanel = () => { try { mount.querySelector('#live-frame-blocked')?.remove(); } catch (_) {} };
    const openOutside = () => {
      const openFn = originalWindowOpen || window.open;
      if (isNativeAndroid()) {
        // En la APK, navegar a otra web abre el navegador del sistema
        try { window.location.href = targetUrl; } catch (_) {}
        return;
      }
      try {
        const w = openFn.call(window, targetUrl, '_blank', 'noopener');
        if (!w) window.location.href = targetUrl;
      } catch (_) {
        window.location.href = targetUrl;
      }
    };
    // La web no deja verse dentro de otra app: en vez de una pantalla vacía, se explica y se dan salidas
    const showBlocked = (mode) => {
      showMode(mode);
      const old = mount.querySelector('#live-iframe');
      try { if (old) { old.removeAttribute('srcdoc'); old.src = 'about:blank'; } } catch (_) {}
      removeBlockedPanel();
      const panel = document.createElement('div');
      panel.id = 'live-frame-blocked';
      panel.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.9rem;padding:1.5rem;text-align:center;background:#000;color:#f3f4f6;z-index:5;';
      const apkHint = isNativeAndroid()
        ? '<p style="margin:0;color:#cbd5e1;font-size:.95rem;max-width:34rem;">Con la última APK se abre en el visor sin publicidad, que sí puede mostrarla.</p>'
        : '';
      panel.innerHTML = `
        <p style="margin:0;font-size:1.15rem;font-weight:600;max-width:34rem;">Esta web no permite verse dentro de TGVideo</p>
        <p style="margin:0;color:#cbd5e1;font-size:.95rem;max-width:34rem;">La propia web lo bloquea (${esc(frameReason || 'protección anti-iframe')}). Ábrela en el navegador para ver el directo.</p>
        ${apkHint}
        <div style="display:flex;gap:.6rem;flex-wrap:wrap;justify-content:center;">
          <button type="button" class="player-osd-action-btn" id="live-blocked-open" data-focusable>↗ Abrir en el navegador</button>
          <button type="button" class="player-osd-action-btn" id="live-blocked-strong" data-focusable>🧹 Probar limpieza fuerte</button>
          <button type="button" class="player-osd-action-btn" id="live-blocked-force" data-focusable>▶ Intentar cargarla igualmente</button>
        </div>`;
      (viewport || mount.querySelector('.live-player') || mount).appendChild(panel);
      panel.querySelector('#live-blocked-open')?.addEventListener('click', (e) => { e.preventDefault(); openOutside(); });
      panel.querySelector('#live-blocked-strong')?.addEventListener('click', (e) => {
        e.preventDefault();
        setWebModePref('strong');
        loadMode('strong');
      });
      // La comprobación puede equivocarse (acortadores, protecciones anti-bots): se deja intentarlo
      panel.querySelector('#live-blocked-force')?.addEventListener('click', (e) => {
        e.preventDefault();
        frameBlocked = false;
        frameReason = '';
        removeBlockedPanel();
        started = false;
        setStatus('Cargando la web…');
        loadOriginal('original');
        setTimeout(() => setStatus(''), 3000);
      });
      setStatus('');
      isPlaying = false;
      markStarted();
      try { panel.querySelector('#live-blocked-open')?.focus?.(); } catch (_) {}
    };

    const showMode = (mode) => {
      currentMode = mode;
      if (cleanBtn) cleanBtn.textContent = WEB_MODE_LABEL[mode];
      if (badge) badge.textContent = WEB_MODE_BADGE[mode];
    };

    // Cambiar src y sandbox de un iframe ya cargado no siempre navega en Safari/iOS:
    // se sustituye el iframe por uno nuevo en cada cambio de modo.
    const freshIframe = (sandbox) => {
      const old = mount.querySelector('#live-iframe');
      if (!old) return null;
      const nf = document.createElement('iframe');
      nf.className = old.className;
      nf.id = 'live-iframe';
      nf.setAttribute('sandbox', sandbox);
      nf.setAttribute('allow', 'autoplay; fullscreen; encrypted-media; picture-in-picture');
      nf.setAttribute('allowfullscreen', '');
      nf.setAttribute('playsinline', '');
      nf.setAttribute('webkit-playsinline', '');
      nf.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');
      nf.tabIndex = -1;
      nf.addEventListener('load', () => {
        if (!nf.getAttribute('src') && !nf.hasAttribute('srcdoc')) return;
        isPlaying = true;
        markStarted();
      });
      try { old.src = 'about:blank'; } catch (_) {}
      removeBlockedPanel();
      old.replaceWith(nf);
      return nf;
    };

    const loadSrc = (src, mode) => {
      if (closed) return;
      if (frameBlocked && (src === targetUrl || src === webUrl)) { showBlocked(mode); return; }
      if (src === webUrl) src = targetUrl;
      const nf = freshIframe(SAFE_SANDBOX);
      if (!nf) return;
      nf.src = src;
      showMode(mode);
    };

    const loadOriginal = (mode = 'original') => loadSrc(targetUrl, mode);

    const loadPlayerOnly = async () => {
      const seq = ++loadSeq;
      showMode('player');
      // Si ya nos han pasado el reproductor embebido (extraído de la web), se usa directamente
      if (webUrl !== url) {
        loadSrc(url, 'player');
        setStatus('Cargando solo el reproductor…');
        setTimeout(() => setStatus(''), 3000);
        return;
      }
      setStatus('Buscando el reproductor de la web…');
      let embed = null;
      try {
        embed = await Promise.race([
          findPlayerEmbedUrl(targetUrl, (u) => fetchPageHtml(u)),
          new Promise((resolve) => setTimeout(() => resolve(null), 9000)),
        ]);
      } catch (_) {}
      if (closed || seq !== loadSeq) return;
      if (embed) {
        loadSrc(embed, 'player');
        setStatus('Cargando solo el reproductor…');
        setTimeout(() => setStatus(''), 3000);
      } else {
        // Web sin reproductor separable (portada, listado de partidos…): se muestra la web limpia con imágenes y
        // sus enlaces se abren DENTRO de TGVideo. Si no se puede limpiar, loadStrong carga la original.
        return loadStrong('player');
      }
    };

    // labelMode: modo que se muestra en el botón ('strong' = elegido por el usuario; 'player' = por defecto,
    // con imágenes permitidas porque aquí la web es navegable y no solo un reproductor)
    let lastStrongLabel = 'strong';
    const navHistory = [];
    const webBackBtn = mount.querySelector('#pl-btn-webback');
    const updateWebBack = () => { if (webBackBtn) webBackBtn.style.display = navHistory.length ? '' : 'none'; };

    const loadStrong = async (labelMode = 'strong') => {
      const seq = ++loadSeq;
      lastStrongLabel = labelMode;
      showMode(labelMode);
      setStatus(labelMode === 'strong' ? 'Preparando limpieza fuerte (experimental)…' : 'Cargando la web…');
      let prepared = null;
      try {
        prepared = await Promise.race([
          prepareCleanPage(targetUrl, (u) => fetchPageHtml(u), { allowImages: labelMode !== 'strong' }),
          new Promise((resolve) => setTimeout(() => resolve(null), CLEAN_TIMEOUT_MS)),
        ]);
      } catch (err) {
        console.warn('[livePlayer] Limpieza fuerte no disponible:', err);
      }
      if (closed || seq !== loadSeq) return;
      if (!prepared?.srcdoc) {
        // Se mantiene el modo "strong" en el botón para que la siguiente pulsación vaya a "player"
        if (frameBlocked) { showBlocked(labelMode); setStatus('La limpieza fuerte tampoco funciona con esta web.'); setTimeout(() => setStatus(''), 4000); return; }
        loadOriginal(labelMode);
        setStatus('Esta web no se puede integrar; se muestra la original (sus enlaces pueden no abrirse). Pulsa el botón para cambiar de modo.');
        setTimeout(() => setStatus(''), 4000);
        return;
      }
      const nf = freshIframe('allow-scripts allow-forms allow-presentation');
      if (!nf) return;
      nf.srcdoc = prepared.srcdoc;
      showMode(labelMode);
      setStatus('Si no se ve bien, pulsa el botón para cambiar de modo.');
      setTimeout(() => setStatus(''), 4000);
    };

    // Enlaces pulsados dentro de la web limpia: el script inyectado avisa y TGVideo carga la página siguiente
    // en este mismo visor (sin ventanas nuevas ni salir de la app).
    const onNavMessage = (e) => {
      const next = e?.data?.tgvNav;
      if (closed || typeof next !== 'string' || !/^https?:\/\//i.test(next)) return;
      const cur = mount.querySelector('#live-iframe');
      if (!cur || e.source !== cur.contentWindow) return;
      if (next === targetUrl) return;
      navHistory.push(targetUrl);
      updateWebBack();
      targetUrl = next;
      frameBlocked = false;
      frameReason = '';
      started = false;
      loadStrong(lastStrongLabel);
    };
    window.addEventListener('message', onNavMessage);
    cleanupExtras.push(() => window.removeEventListener('message', onNavMessage));
    if (webBackBtn) {
      webBackBtn.onclick = (e) => {
        e?.preventDefault?.();
        const prev = navHistory.pop();
        updateWebBack();
        if (!prev) return;
        targetUrl = prev;
        frameBlocked = false;
        started = false;
        loadStrong(lastStrongLabel);
      };
    }

    const loadMode = async (mode) => {
      started = false;
      if (mode === 'strong') { navHistory.length = 0; updateWebBack(); return loadStrong('strong'); }
      if (mode === 'original') { loadSeq++; setStatus('Cargando la web original…'); loadOriginal('original'); setTimeout(() => setStatus(''), 3000); return; }
      return loadPlayerOnly();
    };

    if (cleanBtn) {
      cleanBtn.onclick = (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        const next = WEB_MODES[(WEB_MODES.indexOf(currentMode) + 1) % WEB_MODES.length];
        setWebModePref(next);
        loadMode(next);
      };
    }

    // Abrir fuera (pestaña nueva de Safari/Chrome): en iPhone es la vía segura cuando la web
    // no deja reproducir dentro de un iframe (detecta el sandbox o exige ventana propia).
    const extBtn = mount.querySelector('#pl-btn-external');
    if (extBtn) {
      extBtn.onclick = (e) => {
        e?.preventDefault?.();
        const openFn = originalWindowOpen || window.open;
        try {
          const w = openFn.call(window, webUrl, '_blank', 'noopener');
          if (!w) window.location.href = webUrl;
        } catch (_) {
          window.location.href = webUrl;
        }
      };
    }

    // Resolver acortadores y comprobar si la web prohíbe el iframe (antes: pantalla vacía sin aviso)
    if (!isTrustedEmbed(webUrl)) {
      setStatus('Comprobando la web…');
      const info = await checkFrameable(webUrl);
      if (closed) return close;
      if (info?.finalUrl && /^https?:\/\//i.test(info.finalUrl)) targetUrl = info.finalUrl;
      frameBlocked = info?.blocked === true;
      frameReason = info?.reason || '';
    }

    if (sniffFailed) setStatus('No se pudo extraer la señal directa. Cargando reproductor web…');
    if (cleanBtn) {
      await loadMode(getWebModePref());
    } else {
      setStatus('Cargando reproductor web integrado…');
      loadSrc(url, 'original');
    }
    if (closed) return close;

    // Fallback si el iframe no dispara el evento 'load' o tarda en cargar assets
    setTimeout(() => {
      if (!started && !closed) {
        isPlaying = true;
        markStarted();
      }
    }, 2500);
    return close;
  }

  // APK: ExoPlayer nativo
  if (useExo) {
    try {
      listeners.push(await ExoPlayerPlugin.addListener('onReady', markStarted));
      listeners.push(await ExoPlayerPlugin.addListener('onPlayingChanged', (ev) => {
        isPlaying = Boolean(ev?.isPlaying);
        if (isPlaying) markStarted();
        showOsd();
      }));
      listeners.push(await ExoPlayerPlugin.addListener('onPlayerError', (ev) => fail(ev?.message)));
      await ExoPlayerPlugin.play({ url, mime, resumeAt: 0, title, live: true, headers: headers || {} });
      setStatus('Cargando directo…');
    } catch (err) {
      fail(err?.message || String(err));
    }
    return close;
  }

  // Web: <video> nativo o hls.js
  // Un directo http:// dentro de la web https lo bloquea el navegador (contenido mixto) sin dar error claro
  if (typeof window !== 'undefined' && window.location.protocol === 'https:' && /^http:\/\//i.test(url)) {
    fail('El enlace usa http:// y el navegador no lo deja reproducir dentro de una web https. Ábrelo en el navegador o usa la APK.');
    return close;
  }
  const video = mount.querySelector('#live-video');
  // Safari (iPhone/iPad) reproduce el HLS por su cuenta y manda la web de TGVideo como Referer: muchos CDN
  // de TV lo rechazan (anti-hotlink) y en una pestaña aparte, sin Referer, sí funcionan. Mientras el
  // reproductor está abierto el documento pasa a "no-referrer"; al cerrarlo se restaura.
  noReferrer();
  video.addEventListener('playing', () => { isPlaying = true; markStarted(); showOsd(); });
  video.addEventListener('pause', () => { isPlaying = false; showOsd(); });
  video.addEventListener('error', () => fail('El navegador no puede reproducir este enlace (formato o permisos CORS)'));
  const isHls = mime === 'application/x-mpegURL' || /\.m3u8(\?|$)/i.test(url);
  try {
    if (isHls && !video.canPlayType('application/vnd.apple.mpegurl')) {
      const { default: Hls, FetchLoader } = await import('hls.js');
      if (!Hls.isSupported()) throw new Error('HLS no soportado en este navegador');
      const useFetch = Boolean(FetchLoader) && typeof fetch === 'function' && typeof Request === 'function';
      hls = new Hls({
        // lowLatencyMode da problemas con muchos directos normales (TDT, Wowza, Flumotion…)
        lowLatencyMode: false,
        backBufferLength: 30,
        manifestLoadingMaxRetry: 2,
        levelLoadingMaxRetry: 3,
        fragLoadingMaxRetry: 4,
        // Sin Referer, como al abrir el enlace en una pestaña: algunos CDN rechazan peticiones con el
        // Referer de otra web (anti-hotlink) aunque permitan CORS.
        ...(useFetch ? {
          loader: FetchLoader,
          fetchSetup: (context, initParams) => new Request(context.url, { ...initParams, referrerPolicy: 'no-referrer' }),
        } : {}),
      });
      let netRetries = 0;
      let mediaRetries = 0;
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data?.fatal) return;
        const details = data.details || data.type || 'desconocido';
        const code = data.response?.code;
        // Manifiesto inaccesible: CORS (código 0), geobloqueo (403) o enlace caído (404)
        if (/manifest(Load|Parsing)/i.test(details)) {
          const why = code === 403 ? 'acceso denegado (403): el canal puede estar geobloqueado o caducado'
            : code === 404 ? 'el enlace ya no existe (404)'
            : !code ? 'el servidor no permite reproducirlo desde otra web (CORS) o no responde'
            : `HTTP ${code}`;
          fail(`No se pudo cargar el directo: ${why}.`);
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRetries < 2) {
          netRetries += 1;
          setStatus('Reconectando…');
          try { hls.startLoad(); } catch (_) {}
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) {
          mediaRetries += 1;
          try { mediaRetries === 1 ? hls.recoverMediaError() : (hls.swapAudioCodec(), hls.recoverMediaError()); } catch (_) {}
          return;
        }
        fail(`Error HLS: ${details}${code ? ` (HTTP ${code})` : ''}`);
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      video.src = url;
    }
    setStatus('Cargando directo…');
    await video.play().catch((err) => {
      // iPhone: si el navegador no deja arrancar solo, antes se quedaba en "Cargando…" hasta el tope de tiempo
      if (closed || err?.name !== 'NotAllowedError') return;
      video.controls = true;
      clearTimeout(startTimer);
      setStatus('Toca ▶ en el vídeo para empezar');
    });
  } catch (err) {
    fail(err?.message || String(err));
  }
  return close;
}
