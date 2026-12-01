// src/sports/livePlayer.js
// Reproductor de directos por URL (HLS .m3u8, vídeo directo o reproductor web embebido) para la sección Eventos.
// APK: ExoPlayer nativo (Media3 + HLS). Web: <video> con hls.js. Embebidos: <iframe> con controles OSD.
import { registerPlayerController, unregisterPlayerController } from '../ui/dpad.js';
import { keepScreenOn } from '../player/wakeLock.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

const START_TIMEOUT_MS = 20000;

/**
 * Reproduce una URL en directo dentro de `mount`.
 * - onClose(): el usuario cierra el reproductor.
 * - onError(message): fallo al arrancar o durante la reproducción (permite probar otro enlace).
 * Devuelve una función close().
 */
export async function playLiveUrl({ url, mime = '', title = 'Directo', subtitle = '', mount, onClose, onError }) {
  if (!mount) mount = document.getElementById('app');
  const isIframe = mime === 'iframe' || mime === 'text/html';
  const ExoPlayerPlugin = window.Capacitor?.Plugins?.ExoPlayerPlugin;
  const useExo = !isIframe && isNativeAndroid() && Boolean(ExoPlayerPlugin);

  let closed = false;
  let started = false;
  let isPlaying = false;
  let startTimer = null;
  let osdTimer = null;
  let hls = null;
  const listeners = [];

  mount.innerHTML = `
    <div class="player live-player ${isIframe ? 'player-iframe' : (useExo ? 'player-exoplayer' : 'player-native')}">
      ${isIframe
        ? `<iframe class="live-player-video live-player-iframe" id="live-iframe" src="${esc(url)}" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen style="width: 100%; height: 100%; border: 0; background: #000;"></iframe>`
        : (useExo ? '' : '<video class="live-player-video" id="live-video" playsinline autoplay></video>')
      }
      <div class="live-player-osd" id="live-osd">
        <div class="live-player-top">
          <button class="player-osd-back-btn" id="pl-btn-back" data-focusable title="Volver">←</button>
          <div class="live-player-titles">
            <div class="live-player-title">${esc(title)}</div>
            ${subtitle ? `<div class="live-player-subtitle">${esc(subtitle)}</div>` : ''}
          </div>
          <span class="live-player-badge">● EN DIRECTO</span>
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
    osdTimer = setTimeout(() => { if (started && isPlaying) osd?.classList.add('is-hidden'); }, 4000);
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

  // Reproductor embebido mediante <iframe>
  if (isIframe) {
    const ifr = mount.querySelector('#live-iframe');
    if (ifr) {
      ifr.addEventListener('load', () => {
        isPlaying = true;
        markStarted();
      });
      // Fallback si el origen del iframe no dispara el evento 'load' o tarda
      setTimeout(() => {
        if (!started && !closed) {
          isPlaying = true;
          markStarted();
        }
      }, 3000);
    }
    setStatus('Cargando reproductor web…');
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
      await ExoPlayerPlugin.play({ url, mime, resumeAt: 0, title, live: true });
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
