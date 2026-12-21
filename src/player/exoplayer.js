// src/player/exoplayer.js
// Integración de ExoPlayer nativo para Android TV / APK con túnel de streaming bajo demanda de Telegram,
// soporte de Scrubbing Mode interactivo, SeekParameters optimizados y decodificación por hardware acelerada.
import { getStream, readRange, openStream } from './stream.js';
import { memBreakdownText } from './memDiag.js';
import { setLeanCache } from './readAhead.js';
import { createChunkChannel } from './exoChunkChannel.js';
import { reportMissingFile } from '../sync/channelRecheck.js';
import { ensureConnected, locateVideoMessage } from '../core/telegram.js';
import { formatTime, showToast, bindNextUp } from './ui-helpers.js';
import { scheduleCreditsDetection } from './creditsDetector.js';
import { saveProgress } from './progress.js';
import { getDeviceSettings } from '../ui/settings.js';
import { getDeviceBufferSettings } from '../settings/device.js';
import { badgeText, badgeTitle, nextPlayerId, playerLabel, setDevicePlayer } from './playerPrefs.js';
import { keepScreenOn } from './wakeLock.js';
import { registerPlayerController, unregisterPlayerController } from '../ui/dpad.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// v0.9.84: informe de salud que manda ExoPlayerPlugin cada 15 s y avisos de Android (memoria, temperatura).
const THERMAL_NAMES = ['normal', 'templado', 'caliente', 'muy caliente', 'crítico', 'emergencia', 'apagado'];
const num = (v, d = 0) => (v == null || Number.isNaN(Number(v)) ? '?' : Number(v).toFixed(d));

function webMemoryText() {
  const m = typeof performance !== 'undefined' ? performance.memory : null;
  if (!m?.usedJSHeapSize) return '';
  return ` · web ${(m.usedJSHeapSize / 1048576).toFixed(0)}/${(m.jsHeapSizeLimit / 1048576).toFixed(0)} MB`;
}

// v0.9.88: datos del sistema leídos de /proc por SystemStats.java (caché, escrituras pendientes, presión).
const psiText = (ev, p, name) => {
  if (typeof ev[p] === 'string') return null;
  if (ev[`${p}Some10`] == null) return null;
  const full = ev[`${p}Full10`] != null ? ` / total ${num(ev[`${p}Full10`], 1)}%` : '';
  const ms = ev[`${p}SomeMs`] != null ? ` (${ev[`${p}SomeMs`]} ms parado)` : '';
  return `${name} ${num(ev[`${p}Some10`], 1)}%${full}${ms}`;
};

function sysHealthText(ev) {
  const out = [];
  if (ev.sysCachedMB != null) {
    out.push(`sistema: caché archivos ${num(ev.sysCachedMB)} MB · libre ${num(ev.sysMemFreeMB)} MB`
      + (ev.sysSwapTotalMB ? ` · swap ${num(ev.sysSwapUsedMB)}/${num(ev.sysSwapTotalMB)} MB` : ''));
  }
  if (ev.sysDirtyKB != null) out.push(`pendiente de escribir ${num(ev.sysDirtyKB / 1024, 1)} MB, escribiendo ${num((ev.sysWritebackKB || 0) / 1024, 1)} MB`);
  const psi = [psiText(ev, 'sysPsiMem', 'memoria'), psiText(ev, 'sysPsiIo', 'disco'), psiText(ev, 'sysPsiCpu', 'cpu')].filter(Boolean);
  if (psi.length) out.push(`presión ${psi.join(', ')}`);
  else if (ev.sysPsiMem === 'no disponible') out.push('presión (PSI) no disponible en este equipo');
  const rec = [];
  if (ev.sysScanKswapd) rec.push(`kswapd ${ev.sysScanKswapd} pág`);
  if (ev.sysScanDirect) rec.push(`DIRECTA ${ev.sysScanDirect} pág`);
  if (ev.sysAllocStall) rec.push(`${ev.sysAllocStall} esperas de memoria`);
  if (ev.sysCompactStall) rec.push(`${ev.sysCompactStall} compactaciones`);
  if (ev.sysSwapOutPages || ev.sysSwapInPages) rec.push(`swap ↑${ev.sysSwapOutPages || 0} ↓${ev.sysSwapInPages || 0} pág`);
  if (ev.sysMajFaults) rec.push(`${ev.sysMajFaults} fallos mayores`);
  if (ev.sysRefaults) rec.push(`${ev.sysRefaults} refaltas de caché`);
  if (ev.sysOomKill) rec.push(`${ev.sysOomKill} procesos cerrados por OOM`);
  if (rec.length) out.push(`recuperando memoria: ${rec.join(', ')}`);
  if (ev.procRssMB != null) out.push(`proceso RSS ${num(ev.procRssMB)} MB${ev.procSwapMB ? `, en swap ${num(ev.procSwapMB)} MB` : ''}, ${ev.procThreads ?? '?'} hilos`);
  if (ev.sysLoad1 != null) out.push(`carga ${num(ev.sysLoad1, 2)}`);
  const alarm = ev.sysScanDirect > 0 || ev.sysAllocStall > 0 || ev.sysOomKill > 0
    || ev.sysPsiMemSome10 > 10 || ev.sysPsiIoFull10 > 10 || ev.sysDirtyKB > 65536;
  return { text: out.join(' · '), alarm };
}

function logHealth(ev) {
  const st = (typeof window !== 'undefined' && window.__tgStreamStats) || {};
  const parts = [
    `RAM libre ${num(ev.availMemMB)}/${num(ev.totalMemMB)} MB (límite ${num(ev.thresholdMB)})${ev.lowMemory ? ' BAJA' : ''}`,
    `app ${num(ev.pssMB)} MB (Java ${num(ev.javaUsedMB)}/${num(ev.javaMaxMB)}, nativa ${num(ev.nativeHeapMB)}${ev.graphicsMB != null ? `, gráficos ${num(ev.graphicsMB)}` : ''})${webMemoryText()}`,
  ];
  if (ev.gcCount != null) parts.push(`GC ${ev.gcCount}× ${num(ev.gcMs)} ms${ev.blockingGcMs ? ` (bloqueante ${ev.blockingGcMs} ms)` : ''}`);
  parts.push(`${ev.state || '?'}${ev.playing ? ' ▶' : ' ⏸'} en ${formatTime((Number(ev.positionMs) || 0) / 1000)} · memoria por delante ${num((Number(ev.memAheadMs) || 0) / 1000, 1)} s`);
  if (ev.diskAheadMB != null) parts.push(`disco ${num(ev.diskAheadMB)} MB a ${num(ev.diskSpeedMBps, 2)} MB/s${ev.diskStalledMs > 0 ? ` (parado ${num(ev.diskStalledMs / 1000, 1)} s)` : ''} · libre ${num(ev.cacheFreeMB)} MB`);
  if (st.mBps != null) parts.push(`Telegram ${st.mBps} MB/s`);
  // v0.9.93: desglose de lo que retiene la capa JS (trozos, sockets, peticiones pendientes)
  const jsHeld = memBreakdownText();
  if (jsHeld) parts.push(jsHeld);
  if (ev.thermal != null) parts.push(`temperatura ${THERMAL_NAMES[ev.thermal] || ev.thermal}`);
  if (ev.droppedFrames) parts.push(`${ev.droppedFrames} fotogramas descartados`);
  if (ev.uiLagCount) parts.push(`${ev.uiLagCount} bloqueos del hilo (máx ${ev.uiLagMaxMs} ms)`);
  if (ev.trimCount || ev.lowMemCount) parts.push(`avisos Android: ${ev.trimCount || 0} trim (peor ${ev.trimWorst}), ${ev.lowMemCount || 0} sin memoria`);
  const sys = sysHealthText(ev);
  if (sys.text) parts.push(sys.text);
  const alarm = ev.lowMemory || ev.trimCount || ev.lowMemCount || ev.uiLagCount || ev.blockingGcMs > 200 || ev.thermal >= 3 || sys.alarm;
  (alarm ? console.warn : console.info)(`[salud] #${ev.seq} ${parts.join(' · ')}`);
}

function logAndroidWarning(ev) {
  console.warn(`[android] ${ev.text}`
    + ` · RAM libre ${num(ev.availMemMB)} MB${ev.lowMemory ? ' (baja)' : ''}`
    + ` · Java ${num(ev.javaUsedMB)}/${num(ev.javaMaxMB)} MB${webMemoryText()}`
    + (ev.diskAheadMB != null ? ` · disco ${num(ev.diskAheadMB)} MB` : '')
    + (ev.positionMs != null ? ` · ${ev.playing ? 'reproduciendo' : 'en pausa'} en ${formatTime(Number(ev.positionMs) / 1000)}` : ''));
}

export async function playExoPlayer(opts) {
  const {
    client, peerOf, file, title, profile, resumeAt = 0, mount, sync, nextFile, onNext, fallbackToArt, switchPlayer, onClose,
  } = opts;
  const activeSync = sync || (typeof window !== "undefined" ? window.sync : null);
  const activeProfile = profile || (typeof window !== "undefined" ? window.currentProfile : null);

  const resolveFileKey = () => String(
    file?.key ||
    (file?.channelId && file?.messageId ? `${file.channelId}:${file.messageId}` : "") ||
    (file?.channel?.id && file?.messageId ? `${file.channel.id}:${file.messageId}` : "") ||
    (title?.channel?.id && file?.messageId ? `${title.channel.id}:${file.messageId}` : "") ||
    file?.id ||
    file?.messageId ||
    ""
  );

  const saveAndPushProgress = (pos, dur, isCompleted = false, immediate = false) => {
    const fKey = resolveFileKey();
    const pid = activeProfile?.id;
    if (!fKey || !pid || dur <= 0) return null;
    const prg = saveProgress(pid, fKey, Math.floor(pos), Math.floor(dur), isCompleted);
    if (activeSync) {
      try {
        if (immediate) {
          activeSync.pushProfile({ profile: activeProfile, progress: prg }).catch(err => {
            console.warn("[exoplayer] Error en pushProfile:", err);
          });
        } else {
          activeSync.schedulePush({ profile: activeProfile, progress: prg });
        }
      } catch (err) {
        console.warn("[exoplayer] Fallo programando sync:", err);
      }
    }
    return prg;
  };

  const isAndroidNative = typeof window !== 'undefined' &&
    (window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
  const ExoPlayerPlugin = window.Capacitor?.Plugins?.ExoPlayerPlugin;

  if (!isAndroidNative || !ExoPlayerPlugin) {
    console.warn('[exoplayer] ExoPlayer no disponible en este entorno, cambiando a ArtPlayer.');
    if (typeof fallbackToArt === 'function') return fallbackToArt();
    onClose?.();
    return;
  }

  const devSettings = getDeviceSettings(profile);
  const skipSeconds = Number(devSettings.skipSeconds || 10);

  let stream = null;
  let destroyed = false;

  // Activar modo transparente en html y body para que el reproductor nativo sea visible inmediatamente
  if (typeof document !== 'undefined') {
    document.documentElement.classList.add('exoplayer-active');
    document.body.classList.add('exoplayer-active');
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
  }

  let osdTimer = null;
  let currentDuration = 0;
  let currentPosition = resumeAt || 0;
  let isPlaying = false;
  let lastProgressSave = 0;

  // Estado de Scrubbing interactivo
  let isScrubbing = false;
  let scrubPosition = 0;
  let scrubSeekTimeout = null;
  let dpadScrubDebounceTimer = null;

  mount.innerHTML = `
    <div class="player player-native player-exoplayer">
      <div class="player-tv-osd" id="pl-osd">
        <div class="player-osd-top">
          <button class="player-osd-back-btn" id="pl-btn-back" data-focusable title="Volver">←</button>
          <div class="player-osd-title" id="pl-title">Cargando…</div>
          <div class="player-osd-engine-box">
            <button class="player-osd-badge" id="pl-badge-toggle" title="${badgeTitle('exoplayer')}" data-focusable>${badgeText('exoplayer')}</button>
          </div>
        </div>

        <div class="player-osd-bottom">
          <div class="player-timeline-row">
            <span class="player-osd-time" id="pl-time-cur">0:00</span>
            <div class="player-scrubber-track" id="pl-scrubber" tabindex="0" data-focusable role="slider" aria-label="Línea de tiempo">
              <div class="player-scrubber-disk" id="pl-scrubber-disk"></div>
              <div class="player-scrubber-buffered" id="pl-scrubber-buf"></div>
              <div class="player-scrubber-fill" id="pl-scrubber-fill">
                <div class="player-scrubber-thumb"></div>
              </div>
            </div>
            <span class="player-osd-time" id="pl-time-dur">0:00</span>
          </div>

          <div class="player-controls-row">
            <button class="player-ctrl-btn" id="pl-btn-rw" data-focusable title="Atrasar ${skipSeconds}s">
              <svg viewBox="0 0 24 24"><path d="M11 16.07V7.93c0-.81-.91-1.28-1.54-.77l-4.99 4.07a.996.996 0 0 0 0 1.54l4.99 4.07c.63.51 1.54.04 1.54-.77zm8 0V7.93c0-.81-.91-1.28-1.54-.77l-4.99 4.07a.996.996 0 0 0 0 1.54l4.99 4.07c.63.51 1.54.04 1.54-.77z"/></svg>
            </button>
            <button class="player-ctrl-btn player-ctrl-btn-primary" id="pl-btn-playpause" data-focusable title="Reproducir/Pausar">
              <svg viewBox="0 0 24 24" id="pl-icon-play"><path d="M8 5v14l11-7z"/></svg>
              <svg viewBox="0 0 24 24" id="pl-icon-pause" style="display:none;"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
            </button>
            <button class="player-ctrl-btn" id="pl-btn-ff" data-focusable title="Adelantar ${skipSeconds}s">
              <svg viewBox="0 0 24 24"><path d="M5.54 7.16 10.53 11.23a.996.996 0 0 1 0 1.54l-4.99 4.07c-.63.51-1.54.04-1.54-.77V7.93c0-.81.91-1.28 1.54-.77zm8 0 4.99 4.07a.996.996 0 0 1 0 1.54l-4.99 4.07c-.63.51-1.54.04-1.54-.77V7.93c0-.81.91-1.28 1.54-.77z"/></svg>
            </button>
            <button class="player-ctrl-btn" id="pl-btn-audio" data-focusable title="Pistas de audio">🔊</button>
            <button class="player-ctrl-btn" id="pl-btn-subs" data-focusable title="Subtítulos">CC</button>
          </div>
        </div>
      </div>
      <div class="player-osd-toast" id="pl-osd-toast"></div>
      <div class="player-rebuffer" id="pl-rebuffer" role="status" aria-live="polite" hidden>
        <span class="player-rebuffer-spinner"></span>
        <span class="player-rebuffer-text" id="pl-rebuffer-text">Cargando…</span>
      </div>
      <div class="player-loading" id="pl-loading">
        <div class="spinner"></div>
        <p id="pl-status">Abriendo túnel de streaming para ExoPlayer…</p>
        <p id="pl-substatus" style="margin-top:.5rem;max-width:85%;color:#cbd5e1;font-size:.95rem;line-height:1.4;text-shadow:0 2px 6px rgba(0,0,0,.85);"></p>
      </div>
    </div>
  `;

  const playerEl = mount.querySelector('.player');
  playerEl?.classList.add('native-android-app');
  const osd = mount.querySelector('#pl-osd');
  const loading = mount.querySelector('#pl-loading');
  const statusEl = mount.querySelector('#pl-status');
  const subStatusEl = mount.querySelector('#pl-substatus');
  const titleEl = mount.querySelector('#pl-title');
  const scrubber = mount.querySelector('#pl-scrubber');
  const scrubberBuf = mount.querySelector('#pl-scrubber-buf');
  const scrubberDisk = mount.querySelector('#pl-scrubber-disk');
  const rebufferEl = mount.querySelector('#pl-rebuffer');
  const rebufferText = mount.querySelector('#pl-rebuffer-text');
  let rebufferShown = false;
  const scrubberFill = mount.querySelector('#pl-scrubber-fill');
  const timeCur = mount.querySelector('#pl-time-cur');
  const timeDur = mount.querySelector('#pl-time-dur');
  const iconPlay = mount.querySelector('#pl-icon-play');
  const iconPause = mount.querySelector('#pl-icon-pause');

  const showOsd = () => {
    if (destroyed) return;
    osd.classList.remove('is-hidden');
    clearTimeout(osdTimer);
    if (isPlaying && !isScrubbing) {
      osdTimer = setTimeout(() => {
        if (!destroyed && isPlaying && !isScrubbing) osd.classList.add('is-hidden');
      }, 3000);
    }
  };

  // Búfer de este dispositivo (Ajustes de dispositivo → Búfer). Con «Archivo temporal» y espera inicial,
  // el vídeo no arranca hasta juntar esos segundos: el aviso de precarga se queda en pantalla mientras.
  const bufferPrefs = getDeviceBufferSettings();
  let prebuffering = bufferPrefs.mode === 'disk' && bufferPrefs.startSec > 0;
  const hideLoading = () => {
    if (prebuffering) return;
    if (loading) loading.style.display = 'none';
  };

  // ---- Estado del arranque (solo al iniciar): el usuario ve qué está pasando hasta el primer fotograma ----
  const startup = { done: false, t0: 0, lastByteAt: 0, bytes: 0, lastBytes: 0, lastAt: 0, mbps: 0, retries: 0, big: false, sizeText: '', timer: null };
  const fmtMB = (n) => `${(n / 1048576).toLocaleString('es-ES', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} MB`;
  const fmtSize = (n) => n >= 1073741824
    ? `${(n / 1073741824).toLocaleString('es-ES', { maximumFractionDigits: 1 })} GB`
    : fmtMB(n);
  const setStartupStatus = (main, detail = '') => {
    if (startup.done || destroyed || startup.prebufferShown) return; // el aviso de precarga manda
    if (loading) loading.style.display = 'flex';
    if (statusEl && main) statusEl.textContent = main;
    if (subStatusEl) subStatusEl.textContent = detail;
  };
  const startupDetail = (ev) => {
    if (ev) startup.lastEv = ev; else ev = startup.lastEv;
    const now = Date.now();
    if (now - startup.lastAt >= 1000) {
      const dt = (now - (startup.lastAt || startup.t0)) / 1000;
      if (dt > 0) startup.mbps = (startup.bytes - startup.lastBytes) / 1048576 / dt;
      startup.lastBytes = startup.bytes;
      startup.lastAt = now;
    }
    const parts = [`Descargado ${fmtMB(startup.bytes)}`];
    if (startup.mbps > 0) parts.push(`${startup.mbps.toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB/s`);
    if (ev && ev.bufferedTime > 0) {
      const ahead = Math.max(0, ev.bufferedTime - (ev.currentTime || 0));
      parts.push(`búfer ${ahead.toLocaleString('es-ES', { maximumFractionDigits: 1 })} s de 2,5 s`);
    }
    if (startup.retries > 0) parts.push(`${startup.retries} reintento${startup.retries === 1 ? '' : 's'}`);
    let text = parts.join(' · ');
    if (startup.sizeText) text = `${startup.sizeText}\n${text}`;
    // Solo se avisa si de verdad no llegan datos (antes se avisaba por tiempo total, aunque descargara bien)
    const stalled = (now - (startup.lastByteAt || startup.t0)) / 1000;
    if (stalled > 8) text += `\nEsperando datos de Telegram (${Math.round(stalled)} s sin recibir), sigue intentándolo…`;
    return text;
  };
  const finishStartup = () => {
    if (startup.done) return;
    startup.done = true;
    clearInterval(startup.timer);
    if (subStatusEl) subStatusEl.textContent = '';
    hideLoading();
  };
  if (subStatusEl) subStatusEl.style.whiteSpace = 'pre-line';

  // ---- Aviso de corte: cuando ya estaba reproduciendo y se queda sin datos, se dice qué pasa ----
  const updateRebuffer = (ev) => {
    if (!rebufferEl) return;
    const waiting = startup.done && !prebuffering && !isScrubbing && ev?.state === 'buffering';
    if (!waiting) {
      if (rebufferShown) { rebufferShown = false; rebufferEl.hidden = true; }
      return;
    }
    if (!rebufferShown) { rebufferShown = true; rebufferEl.hidden = false; showOsd(); }
    const num = (n, d = 1) => Number(n).toLocaleString('es-ES', { maximumFractionDigits: d, minimumFractionDigits: d });
    const ahead = Math.max(0, (Number(ev.bufferedTime) || 0) - (Number(ev.currentTime) || 0));
    const parts = [`Cargando… ${num(ahead)} s listos`];
    if (ev.diskAheadMB != null) {
      parts.push(`disco ${num(ev.diskAheadMB, 0)} MB por delante`);
      const speed = Number(ev.diskSpeedMBps) || 0;
      const stalledS = Math.round((Number(ev.diskStalledMs) || 0) / 1000);
      if (stalledS >= 10) parts.push(`sin recibir datos desde hace ${stalledS} s`);
      else if (speed > 0) parts.push(`${num(speed)} MB/s`);
    } else {
      const st = (typeof window !== 'undefined' && window.__tgStreamStats) || {};
      if (st.mBps != null) parts.push(`${st.mBps} MB/s`);
    }
    if (rebufferText) rebufferText.textContent = parts.join(' · ');
  };

  // 1. Gestión de Scrubbing interactivo
  const startScrubbing = async (initialTarget) => {
    if (isScrubbing) return;
    isScrubbing = true;
    scrubber.classList.add('is-scrubbing');
    clearTimeout(osdTimer);
    showOsd();
    try {
      if (typeof ExoPlayerPlugin.setScrubbingMode === 'function') {
        await ExoPlayerPlugin.setScrubbingMode({ enabled: true });
      }
    } catch (_) {}
    if (typeof initialTarget === 'number') {
      updateScrubPosition(initialTarget);
    }
  };

  const updateScrubPosition = (targetSeconds) => {
    if (currentDuration <= 0) return;
    const clamped = Math.max(0, Math.min(currentDuration, targetSeconds));
    scrubPosition = clamped;
    timeCur.textContent = formatTime(clamped);
    const pct = (clamped / currentDuration) * 100;
    scrubberFill.style.width = `${pct}%`;

    // Despacho agrupado de búsqueda rápida (CLOSEST_SYNC) para que el decodificador pinte keyframes al vuelo
    clearTimeout(scrubSeekTimeout);
    scrubSeekTimeout = setTimeout(() => {
      if (destroyed || !isScrubbing) return;
      ExoPlayerPlugin.seekTo({ position: clamped, fast: true }).catch(() => {});
    }, 70);
  };

  const stopScrubbing = async (finalTarget) => {
    if (!isScrubbing) return;
    isScrubbing = false;
    clearTimeout(scrubSeekTimeout);
    clearTimeout(dpadScrubDebounceTimer);
    scrubber.classList.remove('is-scrubbing');

    const target = typeof finalTarget === 'number' ? finalTarget : scrubPosition;
    currentPosition = target;
    timeCur.textContent = formatTime(target);

    try {
      // Posicionamiento final exacto
      await ExoPlayerPlugin.seekTo({ position: target, exact: true });
      if (typeof ExoPlayerPlugin.setScrubbingMode === 'function') {
        await ExoPlayerPlugin.setScrubbingMode({ enabled: false });
      }
    } catch (_) {}

    showOsd();
  };

  // Salto rápido para botones de avance / retroceso
  const fastSeekBy = async (delta) => {
    const current = isScrubbing ? scrubPosition : (currentPosition || 0);
    const target = Math.max(0, Math.min(currentDuration || Infinity, current + delta));
    currentPosition = target;
    timeCur.textContent = formatTime(target);
    if (currentDuration > 0) {
      scrubberFill.style.width = `${Math.min(100, Math.max(0, (target / currentDuration) * 100))}%`;
    }
    await ExoPlayerPlugin.seekTo({ position: target, fast: true }).catch(() => {});
    showToast(playerEl, `${delta < 0 ? '⏪' : '⏩'} ${delta > 0 ? '+' : ''}${delta}s`);
    showOsd();
  };

  // D-Pad controller registration
  registerPlayerController({
    close: () => closePlayer(),
    onPlayPause: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      if (isScrubbing) {
        stopScrubbing();
        return;
      }
      ExoPlayerPlugin.togglePlay();
      showToast(playerEl, isPlaying ? '⏸ Pausa' : '▶ Reproduciendo');
      showOsd();
    },
    onForward: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      fastSeekBy(skipSeconds);
    },
    onRewind: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      fastSeekBy(-skipSeconds);
    },
    onLeft: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      if (osd.classList.contains('is-hidden')) {
        fastSeekBy(-skipSeconds);
        return;
      }
      const cur = document.activeElement;
      if (cur?.id === 'pl-badge-toggle') {
        mount.querySelector('#pl-btn-back')?.focus();
        showOsd();
        return;
      }
      if (cur?.id === 'pl-btn-back') { showOsd(); return; }
      if (cur?.classList.contains('player-ctrl-btn')) {
        const btns = [...mount.querySelectorAll('.player-controls-row .player-ctrl-btn')].filter(b => b.offsetParent);
        const idx = btns.indexOf(cur);
        if (idx > 0) btns[idx - 1].focus();
        showOsd();
        return;
      }
      if (cur === scrubber) {
        // Scrubbing interactivo en la barra con D-pad
        if (!isScrubbing) {
          startScrubbing(currentPosition - skipSeconds);
        } else {
          updateScrubPosition(scrubPosition - skipSeconds);
        }
        clearTimeout(dpadScrubDebounceTimer);
        dpadScrubDebounceTimer = setTimeout(() => {
          if (isScrubbing) stopScrubbing();
        }, 500);
        return;
      }
      fastSeekBy(-skipSeconds);
    },
    onRight: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      if (osd.classList.contains('is-hidden')) {
        fastSeekBy(skipSeconds);
        return;
      }
      const cur = document.activeElement;
      if (cur?.id === 'pl-btn-back') {
        mount.querySelector('#pl-badge-toggle')?.focus();
        showOsd();
        return;
      }
      if (cur?.id === 'pl-badge-toggle') { showOsd(); return; }
      if (cur?.classList.contains('player-ctrl-btn')) {
        const btns = [...mount.querySelectorAll('.player-controls-row .player-ctrl-btn')].filter(b => b.offsetParent);
        const idx = btns.indexOf(cur);
        if (idx !== -1 && idx < btns.length - 1) btns[idx + 1].focus();
        showOsd();
        return;
      }
      if (cur === scrubber) {
        // Scrubbing interactivo en la barra con D-pad
        if (!isScrubbing) {
          startScrubbing(currentPosition + skipSeconds);
        } else {
          updateScrubPosition(scrubPosition + skipSeconds);
        }
        clearTimeout(dpadScrubDebounceTimer);
        dpadScrubDebounceTimer = setTimeout(() => {
          if (isScrubbing) stopScrubbing();
        }, 500);
        return;
      }
      fastSeekBy(skipSeconds);
    },
    onUp: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      if (isScrubbing) {
        stopScrubbing();
      }
      if (osd.classList.contains('is-hidden')) {
        showOsd();
        scrubber.focus();
        return;
      }
      const cur = document.activeElement;
      if (cur?.classList.contains('player-ctrl-btn')) {
        scrubber.focus();
        showOsd();
        return;
      }
      if (cur === scrubber) {
        mount.querySelector('#pl-btn-back')?.focus();
        showOsd();
        return;
      }
      mount.querySelector('#pl-btn-back')?.focus();
      showOsd();
    },
    onDown: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      if (isScrubbing) {
        stopScrubbing();
      }
      if (osd.classList.contains('is-hidden')) {
        showOsd();
        mount.querySelector('#pl-btn-playpause')?.focus();
        return;
      }
      const cur = document.activeElement;
      if (cur?.id === 'pl-btn-back' || cur?.id === 'pl-badge-toggle') {
        scrubber.focus();
        showOsd();
        return;
      }
      if (cur === scrubber) {
        mount.querySelector('#pl-btn-playpause')?.focus();
        showOsd();
        return;
      }
      mount.querySelector('#pl-btn-playpause')?.focus();
      showOsd();
    },
    onSelect: () => {
      if (document.querySelector('.player-tracks-overlay')) return;
      if (isScrubbing) {
        stopScrubbing();
        return;
      }
      if (osd.classList.contains('is-hidden')) {
        // Con los controles ocultos, OK pausa (o reanuda) a la primera y muestra los controles
        ExoPlayerPlugin.togglePlay();
        showToast(playerEl, isPlaying ? '⏸ Pausa' : '▶ Reproduciendo');
        showOsd();
        mount.querySelector('#pl-btn-playpause')?.focus();
        return;
      }
      const focused = document.activeElement;
      if (focused && focused !== scrubber && (focused.matches('[data-focusable]') || focused.tagName === 'BUTTON')) {
        focused.click();
      } else {
        ExoPlayerPlugin.togglePlay();
        showOsd();
      }
    },
  });

  let rangeListener = null;
  let readyListener = null;
  let playingListener = null;
  let progressListener = null;
  let endedListener = null;
  let metricListener = null;
  let prebufferListener = null;
  let chunkChannel = null;
  const rebuffers = { count: 0, totalMs: 0, startedAt: 0 }; // cortes reales de ExoPlayer tras empezar
  let nextUp = null;
  let stopCredits = null;

  const closePlayer = async ({ isSwitching = false } = {}) => {
    if (destroyed) return;
    destroyed = true;
    setLeanCache(false); // v0.9.87: la caché de trozos vuelve a su tamaño normal
    if (typeof document !== 'undefined') {
      document.documentElement.classList.remove('exoplayer-active');
      document.body.classList.remove('exoplayer-active');
      document.documentElement.style.backgroundColor = '';
      document.body.style.backgroundColor = '';
    }
    unregisterPlayerController();
    clearTimeout(osdTimer);
    clearTimeout(scrubSeekTimeout);
    clearTimeout(dpadScrubDebounceTimer);
    keepScreenOn(false);
    if (nextUp?.remove) nextUp.remove();
    stopCredits?.();
    try {
      if (rangeListener?.remove) await rangeListener.remove();
      if (readyListener?.remove) await readyListener.remove();
      if (playingListener?.remove) await playingListener.remove();
      if (progressListener?.remove) await progressListener.remove();
      if (endedListener?.remove) await endedListener.remove();
      if (metricListener?.remove) await metricListener.remove();
      if (prebufferListener?.remove) await prebufferListener.remove();
      await ExoPlayerPlugin.removeAllListeners().catch(() => {});
    } catch (_) {}

    await ExoPlayerPlugin.stop().catch(() => {});
    if (chunkChannel) {
      const cs = chunkChannel.stats();
      console.info(`[exoplayer] Trozos entregados: ${cs.ws} por WebSocket, ${cs.post} por POST.`);
      chunkChannel.close();
      chunkChannel = null;
    }
    if (stream) {
      try { stream.close(); } catch (_) {}
    }
    // v0.9.69: la conexión con Telegram se conserva para el siguiente vídeo (ver stream.js).
    if (rebuffers.count > 0 || rebuffers.startedAt) {
      const mins = rebuffers.startedAt ? ((Date.now() - rebuffers.startedAt) / 60000).toFixed(1) : '?';
      console.info(`[exoplayer] Resumen: ${rebuffers.count} cortes, ${(rebuffers.totalMs / 1000).toFixed(1)} s parado en ${mins} min con el vídeo abierto.`);
    }

    const fileKey = String(file?.key || file?.id || file?.messageId || '');
    if (currentDuration > 0 && fileKey) {
      const progress = saveProgress(profile.id, fileKey, Math.floor(currentPosition), Math.floor(currentDuration));
      if (sync && profile?.id) {
        try {
          sync.pushProfile({ profile, progress }).catch(() => {});
        } catch (_) {}
      }
    }
    mount.innerHTML = '';
    if (!isSwitching) onClose?.();
  };

  try {
    if (loading) loading.style.display = 'flex';
    if (statusEl) statusEl.textContent = 'Conectando con Telegram…';
    const targetChannel = file?.channel || title?.channel;
    const realChannelId = targetChannel?.tgChannelId || targetChannel?.channelId || String(targetChannel?.id || "").split("_top_")[0];
    if (!realChannelId) throw new Error('Canal no encontrado para este archivo.');
    if (statusEl) statusEl.textContent = 'Localizando archivo…';
    // v0.9.71: con límites de tiempo y un reintento (antes podía quedarse colgado para siempre)
    const { peer, msg } = await locateVideoMessage(client, { targetChannel, realChannelId, messageId: file.messageId, peerOf });
    if (destroyed) return;
    if (!msg?.media?.document) { reportMissingFile(realChannelId, file); throw new Error('Vídeo no encontrado en el canal. Revisando el canal para actualizar la biblioteca…'); }
    if (statusEl) statusEl.textContent = 'Iniciando ExoPlayer…';

    const doc = msg.media.document;
    const isMulti = Boolean(file?.isMultiPart || file?.partIds?.length);
    const size = Number(isMulti && file?.size ? file.size : (doc?.size?.toString?.() || doc?.size || file.size || 0));
    const mime = doc?.mimeType || file.mimeType || file.mime || 'video/mp4';
    const name = doc?.attributes?.find(a => a.fileName)?.fileName || file.fileName || file.label || 'video.mp4';
    const displayTitle = title?.nombre || title?.name || file.label || name;

    titleEl.textContent = displayTitle;

    await ensureConnected(client);
    // v0.9.87: con «Archivo temporal» el colchón está en disco: caché de trozos mínima en memoria (antes de openStream)
    setLeanCache(bufferPrefs.mode === 'disk');
    stream = openStream({ client, peer, media: msg.media, size, mime, name, file });

    const serverRes = await ExoPlayerPlugin.startStreamServer();
    const port = serverRes?.port;
    if (!port || port <= 0) throw new Error('No se pudo iniciar el servidor local de streaming.');

    await ExoPlayerPlugin.registerStream({ id: stream.id, size, mime, name });
    const streamUrl = `http://127.0.0.1:${port}/stream/${stream.id}/${encodeURIComponent(name)}`;

    try {
      await ExoPlayerPlugin.removeAllListeners().catch(() => {});
    } catch (_) {}

    // v0.9.91: los trozos van por un WebSocket único (exoChunkChannel.js); POST solo como respaldo
    chunkChannel = createChunkChannel(port);
    rangeListener = await ExoPlayerPlugin.addListener('needRange', async (ev) => {
      const { streamId, start, end, requestId } = ev || {};
      if (!ev || streamId !== stream.id) return;
      const channel = chunkChannel;
      if (!channel) return;
      if (destroyed || !requestId) {
        if (requestId) channel.sendError(requestId).catch(() => {});
        return;
      }
      const s = getStream(streamId);
      if (!s) {
        await channel.sendError(requestId).catch(() => {});
        return;
      }
      try {
        let chunk = await readRange(s, start, end);
        if (destroyed) {
          await channel.sendError(requestId).catch(() => {});
          return;
        }
        const len = chunk?.length || 0;
        await channel.sendChunk(requestId, chunk);
        chunk = null;
        if (!startup.done) { startup.bytes += len; if (len) startup.lastByteAt = Date.now(); }
      } catch (err) {
        console.warn('[exoplayer] Error descargando bloque de Telegram:', err);
        if (!startup.done) {
          startup.retries++;
          setStartupStatus('Reintentando un bloque de Telegram…', startupDetail(null));
        }
        await channel.sendError(requestId).catch(() => {});
      }
    });

    readyListener = await ExoPlayerPlugin.addListener('onReady', (ev) => {
      finishStartup();
      if (typeof document !== 'undefined') {
        document.documentElement.classList.add('exoplayer-active');
        document.body.classList.add('exoplayer-active');
        document.documentElement.style.backgroundColor = 'transparent';
        document.body.style.backgroundColor = 'transparent';
      }
      if (ev?.duration) {
        currentDuration = ev.duration;
        timeDur.textContent = formatTime(currentDuration);
      }
      showToast(playerEl, '▶ ExoPlayer conectado');
      showOsd();
    });

    metricListener = await ExoPlayerPlugin.addListener('onPerformanceMetric', (ev) => {
      if (ev?.type === 'firstFrame') {
        finishStartup();
        if (!rebuffers.startedAt) rebuffers.startedAt = Date.now();
        console.info(`[exoplayer] Tiempo hasta primer fotograma: ${ev.elapsedMs} ms`);
      } else if (ev?.type === 'rebuffer') {
        // Corte REAL: ExoPlayer estaba reproduciendo y se quedó sin datos. Las «esperas del reproductor»
        // de [stream] también cuentan lecturas anticipadas; esto no.
        rebuffers.count++;
        rebuffers.totalMs += Number(ev.durationMs) || 0;
        const st = (typeof window !== 'undefined' && window.__tgStreamStats) || {};
        const diskInfo = ev.diskAheadMB != null
          ? ` · disco ${Number(ev.diskAheadMB).toFixed(0)} MB por delante a ${Number(ev.diskSpeedMBps || 0).toFixed(2)} MB/s`
          : '';
        console.warn(`[exoplayer] Corte ${rebuffers.count}: ${((Number(ev.durationMs) || 0) / 1000).toFixed(1)} s parado en ${formatTime((Number(ev.positionMs) || 0) / 1000)}`
          + `${ev.afterSeek ? ' (tras un salto)' : ''} · descarga ${st.mBps ?? '?'} MB/s${diskInfo} · total ${(rebuffers.totalMs / 1000).toFixed(1)} s`);
      } else if (ev?.type === 'decoderInit') {
        console.info(`[exoplayer] Decodificador hardware: ${ev.decoder} (${ev.durationMs} ms)`);
      } else if (ev?.type === 'audioFormat') {
        // v0.9.71: datos para diagnosticar desfases de audio (passthrough AC3/E-AC3/DTS, canales…)
        console.info(`[exoplayer] Audio: ${ev.mime || '?'}${ev.codecs ? ` (${ev.codecs})` : ''} · ${ev.channels ?? '?'} canales · ${ev.sampleRate ?? '?'} Hz${ev.language ? ` · ${ev.language}` : ''}`);
      } else if (ev?.type === 'audioDecoder') {
        console.info(`[exoplayer] Decodificador de audio: ${ev.decoder}`);
      } else if (ev?.type === 'videoOutput') {
        // v0.9.93: fps del vídeo frente a Hz de la pantalla (microtirones 3:2 si no coinciden)
        // v0.9.95: también la resolución (un vídeo 4K pone la pantalla en 4K si la tele lo admite)
        const res = ev.resolutionAfter && ev.resolutionAfter !== ev.resolutionBefore ? `${ev.resolutionAfter} ` : '';
        const what = ev.switched ? `cambiada a ${res}${ev.refreshAfter} Hz`
          : ev.matchesAlready ? 'ya coincide'
          : !ev.fps ? 'sin cambio (fps aún sin medir)'
          : ev.enabled ? `sin cambio (${ev.reason || 'no hace falta'})`
          : 'ajuste de Hz desactivado';
        const msg = `[exoplayer] Vídeo ${ev.width}x${ev.height} a ${ev.fps || '?'} fps${ev.estimated ? ' (medidos)' : ''} · pantalla ${ev.resolutionBefore ? `${ev.resolutionBefore} ` : ''}a ${ev.refreshBefore} Hz → ${what}${ev.reason4k ? ` · 4K: ${ev.reason4k}` : ''} · modos: ${ev.modes || '?'}`;
        if ((!ev.matchesAlready && !ev.switched && ev.fps) || ev.reason4k) console.warn(msg); else console.info(msg);
      } else if (ev?.type === 'audioOutput') {
        // v0.9.91: si el Dolby/DTS sale sin decodificar (passthrough) o como PCM, para diagnosticar tirones
        console.info(`[exoplayer] Salida de audio: ${ev.passthrough ? `passthrough (${ev.encodingName})` : `PCM (${ev.encodingName})`}`
          + ` · ${ev.sampleRate ?? '?'} Hz · modo Dolby ${ev.dolbyMode || 'auto'}`);
      } else if (ev?.type === 'audioUnderrun') {
        // v0.9.82: con lo que había en memoria/disco y la RAM libre, para distinguir «faltan datos» de «la tele no da abasto»
        const extra = (ev.memAheadMs != null ? ` · en memoria ${(Number(ev.memAheadMs) / 1000).toFixed(1)} s` : '')
          + (ev.diskAheadMB != null ? ` · disco ${Number(ev.diskAheadMB).toFixed(0)} MB` : '')
          + (ev.availMemMB != null ? ` · RAM libre ${ev.availMemMB} MB${ev.lowMemory ? ' (baja)' : ''}` : '');
        console.warn(`[exoplayer] Audio sin datos a tiempo (underrun): búfer ${ev.bufferMs} ms · ${ev.sinceFeedMs} ms sin alimentar${extra}`);
      } else if (ev?.type === 'audioSinkError') {
        console.warn(`[exoplayer] Error de salida de audio: ${ev.message}`);
      } else if (ev?.type === 'droppedFrames') {
        console.warn(`[exoplayer] Fotogramas descartados: ${ev.count} en ${ev.elapsedMs} ms`);
      } else if (ev?.type === 'freeze') {
        // v0.9.82: listo y reproduciendo pero la imagen no avanza (no es falta de datos: eso sería un «Corte»)
        console.warn(`[exoplayer] Congelación en ${formatTime((Number(ev.positionMs) || 0) / 1000)}: ${((Number(ev.stuckMs) || 0) / 1000).toFixed(1)} s sin avanzar`
          + ` · en memoria ${((Number(ev.memAheadMs) || 0) / 1000).toFixed(1)} s · cargando ${ev.isLoading ? 'sí' : 'no'}`
          + (ev.diskAheadMB != null ? ` · disco ${Number(ev.diskAheadMB).toFixed(0)} MB` : '')
          + (ev.availMemMB != null ? ` · RAM libre ${ev.availMemMB} MB${ev.lowMemory ? ' (baja)' : ''}` : '')
          + ` · ${ev.decoder || '?'}`);
      } else if (ev?.type === 'freezeRecover') {
        console.warn(`[exoplayer] Congelación de ${((Number(ev.stuckMs) || 0) / 1000).toFixed(1)} s: recuperando (intento ${ev.attempt})`);
      } else if (ev?.type === 'freezeEnd') {
        console.info(`[exoplayer] Fin de congelación tras ${((Number(ev.stuckMs) || 0) / 1000).toFixed(1)} s${ev.recoveries ? ` (${ev.recoveries} recuperación/es)` : ''}`);
      } else if (ev?.type === 'uiLag') {
        console.warn(`[exoplayer] Hilo principal de Android bloqueado ${ev.ms} ms (mando y barra de tiempo parados)`);
      } else if (ev?.type === 'health') {
        logHealth(ev);
      } else if (ev?.type === 'androidWarning') {
        logAndroidWarning(ev);
      }
    });

    playingListener = await ExoPlayerPlugin.addListener('onPlayingChanged', (ev) => {
      isPlaying = !!ev.isPlaying;
      if (isPlaying && prebuffering) {
        // Empezó (precarga completa o el usuario pulsó ▶): fuera el aviso
        prebuffering = false;
        startup.prebufferShown = false;
        hideLoading();
      }
      keepScreenOn(isPlaying);
      if (iconPlay && iconPause) {
        iconPlay.style.display = isPlaying ? 'none' : 'block';
        iconPause.style.display = isPlaying ? 'block' : 'none';
      }
      if (isPlaying) {
        finishStartup();
        showOsd();
      } else {
        const fileKey = String(file?.key || file?.id || file?.messageId || '');
        if (fileKey && currentDuration > 0) {
          const progress = saveProgress(profile.id, fileKey, Math.floor(currentPosition), Math.floor(currentDuration));
          if (sync && profile?.id) {
            try {
              sync.schedulePush({ profile, progress });
            } catch (_) {}
          }
        }
      }
    });

    nextUp = bindNextUp({
      getTime: () => currentPosition,
      getDuration: () => currentDuration,
      playerEl,
      nextFile,
      title,
      onNext: async (nf) => {
        await closePlayer({ isSwitching: true });
        onNext?.(nf);
      },
    });
    stopCredits = scheduleCreditsDetection(stream, (list) => nextUp?.setCredits(list));

    prebufferListener = await ExoPlayerPlugin.addListener('onPrebuffer', (ev) => {
      if (destroyed || !prebuffering) return;
      startup.prebufferShown = true;
      if (ev?.done) {
        prebuffering = false;
        startup.prebufferShown = false;
        hideLoading();
        return;
      }
      const have = Number(ev?.haveMB) || 0;
      const need = Number(ev?.needMB) || 0;
      const speed = Number(ev?.speedMBps) || 0;
      const num = (n, d = 0) => n.toLocaleString('es-ES', { maximumFractionDigits: d });
      const lines = [];
      if (need > 0) {
        lines.push(`${num(have)} de ${num(need)} MB guardados${speed > 0 ? ` · ${num(speed, 1)} MB/s` : ''}`);
        if (speed > 0 && need > have) lines.push(`Empieza en unos ${formatTime((need - have) / speed)}`);
      } else {
        lines.push(`Leyendo el vídeo… ${num(have)} MB guardados`);
      }
      lines.push('Pulsa ▶ / OK para empezar ya');
      if (loading) loading.style.display = 'flex';
      if (statusEl) statusEl.textContent = `Precargando ${ev?.seconds || bufferPrefs.startSec} s en archivo temporal…`;
      if (subStatusEl) subStatusEl.textContent = lines.join('\n');
    });

    progressListener = await ExoPlayerPlugin.addListener('onPlaybackProgress', (ev) => {
      if (destroyed) return;
      // El reproductor no pudo usar el archivo temporal (sin espacio, señal web…): no hay espera inicial
      if (prebuffering && ev?.bufferMode && ev.bufferMode !== 'disk') {
        prebuffering = false;
      }
      if (!startup.done) {
        // Arranque: se muestra el progreso del búfer inicial en vez de ocultar el cargador
        setStartupStatus(ev?.state === 'buffering' || !ev?.state ? 'Cargando búfer inicial…' : 'Preparando la imagen…', startupDetail(ev));
      } else {
        hideLoading();
      }

      if (ev.duration && ev.duration > 0) {
        currentDuration = ev.duration;
        timeDur.textContent = formatTime(currentDuration);
      }

      // Actualizar búfer cargado: gris claro = lo que ExoPlayer ya tiene en memoria;
      // gris más oscuro = lo guardado por delante en el archivo temporal (búfer de disco)
      if (scrubberBuf && ev.bufferedTime && currentDuration > 0) {
        const bufPct = Math.min(100, Math.max(0, (ev.bufferedTime / currentDuration) * 100));
        scrubberBuf.style.width = `${bufPct}%`;
      }
      if (scrubberDisk && currentDuration > 0) {
        const diskEnd = Math.max(Number(ev.diskBufferedTime) || 0, Number(ev.bufferedTime) || 0);
        scrubberDisk.style.width = ev.diskBufferedTime != null
          ? `${Math.min(100, Math.max(0, (diskEnd / currentDuration) * 100))}%`
          : '0%';
      }
      updateRebuffer(ev);

      // Durante scrubbing no sobreescribir la posición visual interactiva
      if (!isScrubbing) {
        currentPosition = ev.currentTime || 0;
        timeCur.textContent = formatTime(currentPosition);

        if (currentDuration > 0) {
          const pct = Math.min(100, Math.max(0, (currentPosition / currentDuration) * 100));
          scrubberFill.style.width = `${pct}%`;
        }
      }

      nextUp.check();

      const now = Date.now();
      if (now - lastProgressSave > 5000 && currentDuration > 0) {
        lastProgressSave = now;
        const fileKey = String(file?.key || file?.id || file?.messageId || '');
        if (fileKey) {
          const progress = saveProgress(profile.id, fileKey, Math.floor(currentPosition), Math.floor(currentDuration));
          if (sync && profile?.id) {
            try {
              sync.schedulePush({ profile, progress });
            } catch (_) {}
          }
        }
      }
    });

    endedListener = await ExoPlayerPlugin.addListener('onEnded', () => {
      isPlaying = false;
      showOsd();
      const fileKey = String(file?.key || file?.id || file?.messageId || '');
      if (fileKey && currentDuration > 0) {
        const progress = saveProgress(profile.id, fileKey, Math.floor(currentDuration), Math.floor(currentDuration), true);
        if (sync && profile?.id) {
          try {
            sync.schedulePush({ profile, progress }, 0);
          } catch (_) {}
        }
      }
      if (nextFile && onNext) {
        closePlayer({ isSwitching: true });
        onNext(nextFile);
      }
    });

    // Iniciar reproducción nativa con ExoPlayer
    startup.t0 = Date.now();
    startup.lastAt = startup.t0;
    startup.big = size > 4 * 1024 * 1024 * 1024;
    startup.sizeText = startup.big
      ? `Archivo grande (${fmtSize(size)}): búfer ampliado`
      : (size > 0 ? `Archivo de ${fmtSize(size)}` : '');
    if (bufferPrefs.mode === 'disk') startup.sizeText = `${startup.sizeText}${startup.sizeText ? ' · ' : ''}búfer en archivo temporal`;
    else if (bufferPrefs.mode === 'large') startup.sizeText = `${startup.sizeText}${startup.sizeText ? ' · ' : ''}búfer ampliado en memoria`;
    setStartupStatus(resumeAt > 5 ? `Iniciando ExoPlayer y saltando a ${formatTime(resumeAt)}…` : 'Iniciando ExoPlayer…', startupDetail(null));
    startup.timer = setInterval(() => {
      if (startup.done || destroyed) { clearInterval(startup.timer); return; }
      if (subStatusEl) subStatusEl.textContent = startupDetail(null);
    }, 1000);
    await ExoPlayerPlugin.play({
      url: streamUrl,
      resumeAt: Math.floor(resumeAt),
      title: displayTitle,
      size,
      bufferMode: bufferPrefs.mode,
      startBufferSec: bufferPrefs.startSec,
      diskBufferMb: bufferPrefs.diskMb,
      dolbyAudio: bufferPrefs.dolbyAudio,
      matchFrameRate: bufferPrefs.matchFps === 'on'
    });
    if (!startup.done) setStartupStatus('Pidiendo los primeros datos a Telegram…', startupDetail(null));

    // Controles táctiles y botones
    mount.querySelector('#pl-btn-playpause').onclick = () => {
      ExoPlayerPlugin.togglePlay();
      showOsd();
    };

    mount.querySelector('#pl-btn-rw').onclick = () => fastSeekBy(-skipSeconds);
    mount.querySelector('#pl-btn-ff').onclick = () => fastSeekBy(skipSeconds);

    mount.querySelector('#pl-badge-toggle').onclick = async () => {
      const target = setDevicePlayer(profile, nextPlayerId('exoplayer'));
      showToast(playerEl, `Cambiando a ${playerLabel(target)}…`);
      const resume = currentPosition || resumeAt || 0;
      await closePlayer({ isSwitching: true });
      if (typeof switchPlayer === 'function') switchPlayer(resume);
      else if (typeof fallbackToArt === 'function') fallbackToArt();
    };

    mount.querySelector('#pl-btn-back').onclick = closePlayer;

    const openNativeTrackMenu = async (kind) => {
      if (!ExoPlayerPlugin || typeof ExoPlayerPlugin.getTracks !== 'function') {
        showToast(playerEl, 'Pistas no disponibles en este dispositivo');
        return;
      }
      let result = null;
      try {
        result = await ExoPlayerPlugin.getTracks();
        for (let attempt = 0; attempt < 4 && !(result?.audio?.length || result?.text?.length); attempt++) {
          await new Promise((r) => setTimeout(r, 700));
          result = await ExoPlayerPlugin.getTracks();
        }
      } catch (error) {
        console.warn('[exoplayer] getTracks error', error);
        showToast(playerEl, `No se pudieron leer las pistas: ${error?.message || 'error'}`);
        return;
      }
      try {
        const raw = result?.[kind];
        const tracks = Array.isArray(raw)
          ? raw
          : (raw && typeof raw === 'object' ? Object.values(raw) : []);
        const overlay = document.createElement('div');
        overlay.className = 'player-tracks-overlay';
        const titleText = kind === 'audio' ? 'Pistas de audio' : 'Subtítulos';
        const labelFor = (track, index) => {
          if (!track || typeof track !== 'object') return `${titleText} ${index + 1}`;
          return track.label || track.language || `${titleText} ${index + 1}`;
        };
        const noneButton = kind === 'text'
          ? `<button class="player-track-option" data-disabled="true" data-focusable>Desactivados</button>`
          : '';
        const listHtml = tracks.length
          ? tracks.map((track, index) => {
              const selected = !!(track && track.selected);
              return `<button class="player-track-option ${selected ? 'is-selected' : ''}" data-index="${index}" data-focusable>${escapeHtml(labelFor(track, index))}${selected ? ' ✓' : ''}</button>`;
            }).join('')
          : '<div class="player-track-empty">No hay pistas disponibles.</div>';
        overlay.innerHTML = `<div class="player-tracks-menu" role="dialog" aria-label="${titleText}"><div class="player-tracks-title"><span>${titleText}</span><button class="player-tracks-close" data-focusable aria-label="Cerrar">✕</button></div><div class="player-tracks-list">${noneButton}${listHtml}</div></div>`;
        playerEl.appendChild(overlay);

        const closeMenu = () => {
          try { overlay.remove(); } catch (_) {}
          try {
            (kind === 'audio' ? mount.querySelector('#pl-btn-audio') : mount.querySelector('#pl-btn-subs'))?.focus?.();
          } catch (_) {}
        };
        overlay.querySelector('.player-tracks-close')?.addEventListener('click', closeMenu);
        overlay.querySelectorAll('.player-track-option').forEach((button) => {
          button.addEventListener('click', async () => {
            try {
              if (button.dataset.disabled === 'true') {
                await ExoPlayerPlugin.selectTrack({ type: 'text', enabled: false });
              } else {
                const track = tracks[Number(button.dataset.index)];
                if (track) {
                  await ExoPlayerPlugin.selectTrack({
                    type: kind,
                    group: Number(track.group),
                    track: Number(track.track),
                    enabled: true,
                  });
                }
              }
              showToast(playerEl, `${titleText}: ${button.textContent.trim()}`);
              closeMenu();
            } catch (error) {
              console.warn('[exoplayer] selectTrack error', error);
              showToast(playerEl, `No se pudo cambiar la pista: ${error?.message || 'error'}`);
            }
          });
        });
        overlay.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' || e.key === 'Back' || e.keyCode === 4) {
            e.preventDefault();
            e.stopPropagation();
            closeMenu();
            return;
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            const options = [...overlay.querySelectorAll('[data-focusable]')].filter(el => !el.disabled);
            const current = options.indexOf(document.activeElement);
            const delta = e.key === 'ArrowUp' ? -1 : 1;
            const next = Math.max(0, Math.min(options.length - 1, (current < 0 ? 0 : current) + delta));
            options[next]?.focus?.();
          }
        });
        setTimeout(() => {
          try { overlay.querySelector('.player-track-option, .player-tracks-close')?.focus?.(); } catch (_) {}
        }, 50);
      } catch (error) {
        console.warn('[exoplayer] menú de pistas error', error);
        showToast(playerEl, `Error al mostrar pistas: ${error?.message || 'error'}`);
      }
    };

    mount.querySelector('#pl-btn-audio').onclick = () => openNativeTrackMenu('audio');
    mount.querySelector('#pl-btn-subs').onclick = () => openNativeTrackMenu('text');

    // Manejo táctil / ratón de la barra con Scrubbing interactivo suave
    const getPosFromEvent = (e) => {
      const rect = scrubber.getBoundingClientRect();
      if (!rect.width || currentDuration <= 0) return 0;
      const clientX = e.clientX ?? e.touches?.[0]?.clientX ?? 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * currentDuration;
    };

    scrubber.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { scrubber.setPointerCapture(e.pointerId); } catch (_) {}
      const target = getPosFromEvent(e);
      startScrubbing(target);
    });

    scrubber.addEventListener('pointermove', (e) => {
      if (!isScrubbing) return;
      e.preventDefault();
      const target = getPosFromEvent(e);
      updateScrubPosition(target);
    });

    const finishPointerScrub = (e) => {
      if (!isScrubbing) return;
      e.preventDefault();
      try { scrubber.releasePointerCapture(e.pointerId); } catch (_) {}
      const finalTarget = getPosFromEvent(e);
      stopScrubbing(finalTarget);
    };

    scrubber.addEventListener('pointerup', finishPointerScrub);
    scrubber.addEventListener('pointercancel', finishPointerScrub);

    // Eventos directos sobre el contenedor del reproductor
    playerEl.addEventListener('keydown', (e) => {
      // OK lo atiende onSelect (dpad.js): necesita saber si los controles estaban ocultos para pausar a la primera
      const isOkKey = e.key === 'Enter' || e.key === ' ' || e.keyCode === 13 || e.keyCode === 23;
      if (!isOkKey) showOsd();
      if (['Escape', 'GoBack', 'Back'].includes(e.key) || e.keyCode === 4 ||
          (e.key === 'Backspace' && !['INPUT', 'TEXTAREA'].includes(e.target.tagName))) {
        e.preventDefault();
        e.stopPropagation();
        closePlayer();
        return;
      }

      const isPlayPauseKey = e.key === 'MediaPlayPause' || e.key === 'MediaPlay' || e.key === 'MediaPause' ||
        e.key === 'Play' || e.key === 'Pause' || e.key === 'ToggleMediaPlayPause' ||
        e.keyCode === 179 || e.keyCode === 85 || e.keyCode === 126 || e.keyCode === 127 || e.keyCode === 250 || e.keyCode === 19;
      if (isPlayPauseKey) {
        e.preventDefault();
        if (isScrubbing) {
          stopScrubbing();
          return;
        }
        ExoPlayerPlugin.togglePlay();
        showToast(playerEl, isPlaying ? '⏸ Pausa' : '▶ Reproduciendo');
        return;
      }

      const isForwardKey = e.key === 'MediaFastForward' || e.key === 'FastForward' ||
        e.key === 'MediaTrackNext' || e.key === 'MediaSkipForward' || e.key === 'MediaStepForward' ||
        e.keyCode === 228 || e.keyCode === 90 || e.keyCode === 178 || e.keyCode === 87 || e.keyCode === 176 || e.keyCode === 272 || e.keyCode === 274;
      if (isForwardKey) {
        e.preventDefault();
        fastSeekBy(skipSeconds);
        return;
      }

      const isRewindKey = e.key === 'MediaRewind' || e.key === 'Rewind' ||
        e.key === 'MediaTrackPrevious' || e.key === 'MediaSkipBackward' || e.key === 'MediaStepBackward' ||
        e.keyCode === 227 || e.keyCode === 89 || e.keyCode === 177 || e.keyCode === 88 || e.keyCode === 273 || e.keyCode === 275;
      if (isRewindKey) {
        e.preventDefault();
        fastSeekBy(-skipSeconds);
        return;
      }
    });

    playerEl.addEventListener('mousemove', showOsd);
    playerEl.addEventListener('click', showOsd);
    showOsd();

  } catch (err) {
    console.error('[exoplayer] Fallo al inicializar ExoPlayer:', err);
    document.body.classList.remove('exoplayer-active');
    statusEl.textContent = `No se pudo abrir ExoPlayer: ${err?.message || 'error desconocido'}.`;
    loading.style.display = 'flex';
    showToast(playerEl, 'Error con ExoPlayer. Cambiando a ArtPlayer…');
    if (typeof fallbackToArt === 'function') {
      await closePlayer({ isSwitching: true });
      return fallbackToArt();
    }
    await closePlayer();
  }
}
