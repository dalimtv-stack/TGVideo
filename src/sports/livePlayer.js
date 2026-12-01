// src/sports/livePlayer.js
// Reproductor de directos por URL (HLS .m3u8, vídeo directo o reproductor web embebido) para la sección Eventos.
// APK: ExoPlayer nativo (Media3 + HLS). Web: <video> con hls.js.
// Webs de retransmisión (mime iframe/text/html) en el APK: primero se intenta extraer la señal real con un
// WebView oculto (StreamSniffer) y reproducirla con ExoPlayer a pantalla completa y con el mando.
// Solo si no se encuentra señal se usa como último recurso el <iframe> con aislamiento de anuncios,
// modo zoom/maximizado y navegación completa con el mando a distancia (D-Pad).
import { registerPlayerController, unregisterPlayerController } from '../ui/dpad.js';
import { keepScreenOn } from '../player/wakeLock.js';
import { isSnifferAvailable, resolveStream, cancelSniffer } from './streamSniffer.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

const START_TIMEOUT_MS = 20000;
const SNIFF_TIMEOUT_MS = 15000;
const PREFS_KEY = 'tgvideo_webplayer_prefs';

function loadWebPlayerPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        isMaximized: parsed.isMaximized !== false,
        zoom: typeof parsed.zoom === 'number' ? Math.min(Math.max(parsed.zoom, 1.0), 2.2) : 1.45,
        offsetY: typeof parsed.offsetY === 'number' ? Math.min(Math.max(parsed.offsetY, -30), 25) : -8,
      };
    }
  } catch (_) {}
  return { isMaximized: true, zoom: 1.45, offsetY: -8 };
}

function saveWebPlayerPrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {}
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
          <button class="player-osd-back-btn" id="pl-btn-back" data-focusable title="Volver a la agenda (Atrás)">←</button>
          <div class="live-player-titles">
            <div class="live-player-title">${esc(title)}</div>
            ${subtitle ? `<div class="live-player-subtitle">${esc(subtitle)}</div>` : ''}
          </div>
          <span class="live-player-badge is-web">● BUSCANDO SEÑAL</span>
        </div>
        <div class="live-player-status" id="live-status">Buscando la señal del directo…</div>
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

    registerPlayerController({ close: abort, onSelect: () => {}, onPlayPause: () => {} });
    const backBtn = mount.querySelector('#pl-btn-back');
    if (backBtn) {
      backBtn.onclick = abort;
      backBtn.focus();
    }

    resolveStream({ url, timeoutMs: SNIFF_TIMEOUT_MS })
      .then((stream) => finish({ status: 'ok', stream }))
      .catch((err) => {
        if (err?.code === 'CANCELLED') finish({ status: 'closed' });
        else finish({ status: 'failed', message: err?.message || 'No se encontró señal' });
      });
  });
}

/**
 * Reproduce una URL en directo dentro de `mount`.
 * - headers: cabeceras HTTP (Referer, Origin, User-Agent, Cookie) para ExoPlayer (señal capturada).
 * - skipSniff: no intentar extraer la señal con el WebView oculto (uso interno).
 * - onClose(): el usuario cierra el reproductor.
 * - onError(message): fallo al arrancar o durante la reproducción (permite probar otro enlace).
 * Devuelve una función close().
 */
export async function playLiveUrl({ url, mime = '', headers = null, skipSniff = false, title = 'Directo', subtitle = '', mount, onClose, onError }) {
  if (!mount) mount = document.getElementById('app');
  const isIframe = mime === 'iframe' || mime === 'text/html';
  const ExoPlayerPlugin = window.Capacitor?.Plugins?.ExoPlayerPlugin;
  const useExo = !isIframe && isNativeAndroid() && Boolean(ExoPlayerPlugin);

  // Webs de retransmisión en el APK: extraer primero la señal real (sin web visible, sin anuncios)
  let sniffFailed = false;
  if (isIframe && !skipSniff && isNativeAndroid() && ExoPlayerPlugin && isSnifferAvailable()) {
    const result = await sniffPhase({ url, title, subtitle, mount });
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
    console.warn('[livePlayer] Sin señal directa, se usa el reproductor web:', result.message);
    sniffFailed = true;
  }

  let closed = false;
  let started = false;
  let isPlaying = false;
  let startTimer = null;
  let osdTimer = null;
  let hintTimer = null;
  let hls = null;
  let originalWindowOpen = null;
  const listeners = [];

  // Preferencias de zoom y posición para webs embebidas
  const webPrefs = loadWebPlayerPrefs();
  let isMaximized = webPrefs.isMaximized;
  let currentZoom = webPrefs.zoom;
  let currentOffsetY = webPrefs.offsetY;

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
            <div class="live-player-iframe-scaler ${isMaximized ? 'is-maximized' : ''}" id="live-iframe-scaler">
              <iframe
                class="live-player-video live-player-iframe"
                id="live-iframe"
                src="${esc(url)}"
                sandbox="allow-scripts allow-same-origin allow-forms"
                allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                allowfullscreen
                tabindex="-1"
              ></iframe>
            </div>
           </div>`
        : (useExo ? '' : '<video class="live-player-video" id="live-video" playsinline autoplay></video>')
      }
      <div class="live-player-osd" id="live-osd">
        <div class="live-player-top">
          <button class="player-osd-back-btn" id="pl-btn-back" data-focusable title="Volver a la agenda (Atrás)">←</button>
          <div class="live-player-titles">
            <div class="live-player-title">${esc(title)}</div>
            ${subtitle ? `<div class="live-player-subtitle">${esc(subtitle)}</div>` : ''}
          </div>
          ${isIframe ? `
            <div class="live-player-iframe-controls" id="live-iframe-controls">
              <button class="player-osd-action-btn is-primary" id="pl-btn-zoom" data-focusable title="Alternar entre vídeo maximizado y web normal">
                ${isMaximized ? '🌐 Ver web completa' : '⛶ Maximizar vídeo'}
              </button>
              <button class="player-osd-action-btn" id="pl-btn-pan-up" data-focusable title="Subir posición del vídeo">▲ Subir</button>
              <button class="player-osd-action-btn" id="pl-btn-pan-down" data-focusable title="Bajar posición del vídeo">▼ Bajar</button>
              <button class="player-osd-action-btn" id="pl-btn-zoom-in" data-focusable title="Aumentar zoom">+ Zoom</button>
              <button class="player-osd-action-btn" id="pl-btn-zoom-out" data-focusable title="Reducir zoom">- Zoom</button>
              <button class="player-osd-action-btn" id="pl-btn-reload" data-focusable title="Recargar reproductor">↻ Recargar</button>
              <button class="player-osd-action-btn" id="pl-btn-ext" data-focusable title="Abrir en navegador externo">↗ Navegador</button>
            </div>
          ` : ''}
          <span class="live-player-badge ${isIframe ? 'is-web' : ''}">${isIframe ? '● REPRODUCTOR WEB' : '● EN DIRECTO'}</span>
        </div>
        <div class="live-player-zoom-hint" id="live-zoom-hint" style="display: none;"></div>
        <div class="live-player-status" id="live-status">Conectando…</div>
      </div>
    </div>`;

  const osd = mount.querySelector('#live-osd');
  const statusEl = mount.querySelector('#live-status');
  const scalerEl = mount.querySelector('#live-iframe-scaler');
  const zoomHintEl = mount.querySelector('#live-zoom-hint');

  const setStatus = (txt) => {
    if (!statusEl) return;
    statusEl.textContent = txt || '';
    statusEl.style.display = txt ? 'block' : 'none';
  };

  const showHint = (msg) => {
    if (!zoomHintEl) return;
    zoomHintEl.textContent = msg;
    zoomHintEl.style.display = 'block';
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      if (zoomHintEl) zoomHintEl.style.display = 'none';
    }, 2800);
  };

  const applyScalerTransform = () => {
    if (!scalerEl) return;
    if (isMaximized) {
      scalerEl.classList.add('is-maximized');
      scalerEl.style.transform = `scale(${currentZoom}) translateY(${currentOffsetY}%)`;
    } else {
      scalerEl.classList.remove('is-maximized');
      scalerEl.style.transform = 'none';
    }
    const zoomBtn = mount.querySelector('#pl-btn-zoom');
    if (zoomBtn) {
      zoomBtn.textContent = isMaximized ? '🌐 Ver web completa' : '⛶ Maximizar vídeo';
    }
    saveWebPlayerPrefs({ isMaximized, zoom: currentZoom, offsetY: currentOffsetY });
  };

  if (isIframe) {
    applyScalerTransform();
  }

  const showOsd = () => {
    osd?.classList.remove('is-hidden');
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => {
      // Ocultar OSD tras 4.5 segundos para dejar el reproductor despejado
      if (started) osd?.classList.add('is-hidden');
    }, 4500);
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
    clearTimeout(hintTimer);
    unregisterPlayerController();
    keepScreenOn(false);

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
      const ifr = mount.querySelector('#live-iframe');
      if (ifr) {
        try { ifr.src = 'about:blank'; } catch (_) {}
      }
    } else {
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

  // Navegación con mando a distancia (D-Pad)
  if (isIframe) {
    const getFocusableButtons = () => {
      const container = mount.querySelector('.live-player-top');
      if (!container) return [];
      return Array.from(container.querySelectorAll('[data-focusable]')).filter(el => el.offsetParent !== null && !el.disabled);
    };

    const moveOsdFocus = (delta) => {
      const btns = getFocusableButtons();
      if (!btns.length) return;
      const active = document.activeElement;
      let idx = btns.indexOf(active);
      if (idx === -1) {
        // Si ningún botón tiene foco, enfocar el botón de maximizar o volver
        const preferred = mount.querySelector('#pl-btn-zoom') || btns[0];
        preferred?.focus();
        return;
      }
      idx = (idx + delta + btns.length) % btns.length;
      btns[idx]?.focus();
    };

    registerPlayerController({
      close,
      onLeft: () => {
        showOsd();
        moveOsdFocus(-1);
      },
      onRight: () => {
        showOsd();
        moveOsdFocus(1);
      },
      onUp: () => {
        showOsd();
        // Si el foco no está en los botones, enfocar el botón de maximizar
        const active = document.activeElement;
        const btns = getFocusableButtons();
        if (!btns.includes(active)) {
          (mount.querySelector('#pl-btn-zoom') || btns[0])?.focus();
        } else {
          // Si ya está enfocado, ajustar posición hacia arriba
          currentOffsetY = Math.max(currentOffsetY - 3, -30);
          isMaximized = true;
          applyScalerTransform();
          showHint(`Posición ajustada: ${currentOffsetY}% (Zoom: ${Math.round(currentZoom * 100)}%)`);
        }
      },
      onDown: () => {
        if (!osd?.classList.contains('is-hidden')) {
          const active = document.activeElement;
          const btns = getFocusableButtons();
          if (btns.includes(active)) {
            // Ajustar posición hacia abajo
            currentOffsetY = Math.min(currentOffsetY + 3, 25);
            isMaximized = true;
            applyScalerTransform();
            showHint(`Posición ajustada: ${currentOffsetY}% (Zoom: ${Math.round(currentZoom * 100)}%)`);
          } else {
            osd.classList.add('is-hidden');
          }
        } else {
          showOsd();
        }
      },
      onSelect: () => {
        if (osd?.classList.contains('is-hidden')) {
          showOsd();
          (mount.querySelector('#pl-btn-zoom') || getFocusableButtons()[0])?.focus();
          return;
        }
        const active = document.activeElement;
        if (active && active.hasAttribute('data-focusable')) {
          active.click();
        } else {
          (mount.querySelector('#pl-btn-zoom') || getFocusableButtons()[0])?.click();
        }
      },
      onPlayPause: () => {
        showOsd();
        // Alternar modo maximizado
        isMaximized = !isMaximized;
        applyScalerTransform();
        showHint(isMaximized ? `Vídeo maximizado (${Math.round(currentZoom * 100)}%)` : 'Vista web completa (100%)');
      },
    });

    // Eventos de los botones OSD para iframe
    const zoomToggleBtn = mount.querySelector('#pl-btn-zoom');
    if (zoomToggleBtn) {
      zoomToggleBtn.onclick = (e) => {
        e.stopPropagation();
        isMaximized = !isMaximized;
        applyScalerTransform();
        showHint(isMaximized ? `Vídeo maximizado (${Math.round(currentZoom * 100)}%)` : 'Vista web normal (100%)');
        showOsd();
      };
    }

    const panUpBtn = mount.querySelector('#pl-btn-pan-up');
    if (panUpBtn) {
      panUpBtn.onclick = (e) => {
        e.stopPropagation();
        currentOffsetY = Math.max(currentOffsetY - 3, -30);
        isMaximized = true;
        applyScalerTransform();
        showHint(`Posición: ${currentOffsetY}% (Zoom: ${Math.round(currentZoom * 100)}%)`);
        showOsd();
      };
    }

    const panDownBtn = mount.querySelector('#pl-btn-pan-down');
    if (panDownBtn) {
      panDownBtn.onclick = (e) => {
        e.stopPropagation();
        currentOffsetY = Math.min(currentOffsetY + 3, 25);
        isMaximized = true;
        applyScalerTransform();
        showHint(`Posición: ${currentOffsetY}% (Zoom: ${Math.round(currentZoom * 100)}%)`);
        showOsd();
      };
    }

    const zoomInBtn = mount.querySelector('#pl-btn-zoom-in');
    if (zoomInBtn) {
      zoomInBtn.onclick = (e) => {
        e.stopPropagation();
        currentZoom = Math.min(Math.round((currentZoom + 0.1) * 100) / 100, 2.2);
        isMaximized = true;
        applyScalerTransform();
        showHint(`Zoom: ${Math.round(currentZoom * 100)}% · Desp: ${currentOffsetY}%`);
        showOsd();
      };
    }

    const zoomOutBtn = mount.querySelector('#pl-btn-zoom-out');
    if (zoomOutBtn) {
      zoomOutBtn.onclick = (e) => {
        e.stopPropagation();
        currentZoom = Math.max(Math.round((currentZoom - 0.1) * 100) / 100, 1.0);
        isMaximized = true;
        applyScalerTransform();
        showHint(`Zoom: ${Math.round(currentZoom * 100)}% · Desp: ${currentOffsetY}%`);
        showOsd();
      };
    }

    const reloadBtn = mount.querySelector('#pl-btn-reload');
    if (reloadBtn) {
      reloadBtn.onclick = (e) => {
        e.stopPropagation();
        const ifr = mount.querySelector('#live-iframe');
        if (ifr) {
          setStatus('Recargando reproductor web…');
          ifr.src = url;
        }
        showOsd();
      };
    }

    const extBtn = mount.querySelector('#pl-btn-ext');
    if (extBtn) {
      extBtn.onclick = (e) => {
        e.stopPropagation();
        if (originalWindowOpen) {
          originalWindowOpen(url, '_blank', 'noopener,noreferrer');
        } else if (typeof window !== 'undefined') {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      };
    }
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
  }, START_TIMEOUT_MS);

  const markStarted = () => {
    if (started || closed) return;
    started = true;
    clearTimeout(startTimer);
    setStatus('');
    showOsd();
  };

  keepScreenOn(true);

  // Último recurso: reproductor embebido mediante <iframe>
  if (isIframe) {
    const ifr = mount.querySelector('#live-iframe');
    if (ifr) {
      ifr.addEventListener('load', () => {
        isPlaying = true;
        markStarted();
        if (isMaximized) {
          showHint(`Vídeo maximizado (${Math.round(currentZoom * 100)}%). Pulsa OK o flechas para controles.`);
        }
        // Enfocar el botón de maximizar en el OSD para tener control inmediato con el mando
        setTimeout(() => {
          mount.querySelector('#pl-btn-zoom')?.focus();
        }, 100);
      });
      // Fallback si el origen del iframe no dispara el evento 'load' o tarda en cargar assets
      setTimeout(() => {
        if (!started && !closed) {
          isPlaying = true;
          markStarted();
          mount.querySelector('#pl-btn-zoom')?.focus();
        }
      }, 2500);
    }
    setStatus(sniffFailed ? 'No se pudo extraer la señal directa. Cargando reproductor web…' : 'Cargando reproductor web integrado…');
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
  const video = mount.querySelector('#live-video');
  video.addEventListener('playing', () => { isPlaying = true; markStarted(); showOsd(); });
  video.addEventListener('pause', () => { isPlaying = false; showOsd(); });
  video.addEventListener('error', () => fail('El navegador no puede reproducir este enlace (formato o permisos CORS)'));
  const isHls = mime === 'application/x-mpegURL' || /\.m3u8(\?|$)/i.test(url);
  try {
    if (isHls && !video.canPlayType('application/vnd.apple.mpegurl')) {
      const { default: Hls } = await import('hls.js');
      if (!Hls.isSupported()) throw new Error('HLS no soportado en este navegador');
      hls = new Hls({ lowLatencyMode: true, backBufferLength: 30 });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (data?.fatal) fail(`Error HLS: ${data.details || data.type || 'desconocido'}`);
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      video.src = url;
    }
    setStatus('Cargando directo…');
    await video.play().catch(() => {});
  } catch (err) {
    fail(err?.message || String(err));
  }
  return close;
}
