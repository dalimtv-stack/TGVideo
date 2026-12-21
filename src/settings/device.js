// src/settings/device.js
// Configuración por dispositivo (almacenada localmente en localStorage, específica de este equipo)

export const DEFAULT_POSTER_SIZE = 480;
export const DEFAULT_POSTER_QUALITY = 0.72;

// Re-exportar límites y configuración de cuenta para compatibilidad retroactiva
export {
  TELEGRAM_MAX_NORMAL_BYTES,
  TELEGRAM_MAX_PREMIUM_BYTES,
  getTelegramAccountType,
  setTelegramAccountType,
  getTelegramMaxFileSize,
  hasConfiguredTelegramAccountType,
  detectTelegramAccountType,
  isTelegramPremium,
} from './account.js';

/**
 * Obtiene el tamaño máximo (lado mayor en píxeles) configurado para las portadas en caché de este dispositivo.
 * Por defecto actual: 480 px.
 */
export function getDevicePosterSize() {
  if (typeof localStorage === 'undefined') return DEFAULT_POSTER_SIZE;
  const raw = localStorage.getItem('tgvideo_device_poster_size');
  if (!raw) return DEFAULT_POSTER_SIZE;
  const val = Number(raw);
  return (val && !isNaN(val) && val >= 120 && val <= 2400) ? val : DEFAULT_POSTER_SIZE;
}

/**
 * Obtiene la calidad de compresión (0.1 a 1.0) configurada para las portadas en caché de este dispositivo.
 * Por defecto actual: 0.72 (72%).
 */
export function getDevicePosterQuality() {
  if (typeof localStorage === 'undefined') return DEFAULT_POSTER_QUALITY;
  const raw = localStorage.getItem('tgvideo_device_poster_quality');
  if (!raw) return DEFAULT_POSTER_QUALITY;
  const val = Number(raw);
  return (val && !isNaN(val) && val >= 0.1 && val <= 1.0) ? val : DEFAULT_POSTER_QUALITY;
}

/**
 * Guarda el tamaño y la calidad de las portadas exclusivamente en este dispositivo (localStorage).
 * No se comparte con otros dispositivos ni se asocia a perfiles de usuario.
 */
export function setDevicePosterSettings(size, quality) {
  if (typeof localStorage === 'undefined') return;
  const numSize = Number(size);
  if (numSize && !isNaN(numSize) && numSize >= 120 && numSize <= 2400) {
    localStorage.setItem('tgvideo_device_poster_size', String(numSize));
  }
  const numQuality = Number(quality);
  if (numQuality && !isNaN(numQuality) && numQuality >= 0.1 && numQuality <= 1.0) {
    localStorage.setItem('tgvideo_device_poster_quality', String(numQuality));
  }
}
/** La elección local de este equipo prevalece sobre copias antiguas del perfil en Telegram. */
export function resolveDevicePlayer({ localPlayer, legacyLocalPlayer, devicePlayer, profilePlayer, androidApp = false } = {}) {
  const valid = value => ['artplayer', 'native', 'exoplayer'].includes(value);
  const chosen = [localPlayer, legacyLocalPlayer, devicePlayer, profilePlayer].find(valid) || 'artplayer';
  return !androidApp && chosen === 'exoplayer' ? 'artplayer' : chosen;
}

// ---- Búfer del reproductor (solo APK con ExoPlayer, solo este dispositivo) ----
// Pensado para equipos con wifi inestable: «Ampliado» guarda más en memoria y «Archivo temporal» guarda el
// vídeo por delante en el almacenamiento del equipo (cientos de MB o varios GB), y puede esperar a tener
// unos segundos guardados antes de empezar.
export const BUFFER_MODES = ['auto', 'large', 'disk'];
export const BUFFER_START_SECONDS = [0, 10, 30, 60, 120, 300];
export const BUFFER_DISK_MB = [512, 1024, 2048, 4096, 8192];
// v0.9.91: sonido Dolby/DTS (AC3, E-AC3, DTS) con ExoPlayer. «auto» = como siempre: si la tele o la barra de sonido
// lo aceptan, se envía sin decodificar (passthrough). «decode» = lo decodifica el propio equipo y sale como PCM;
// en algunos equipos el passthrough da tirones o microsaltos de imagen porque el reloj del audio avanza a saltos.
export const DOLBY_AUDIO_MODES = ['auto', 'decode'];
// v0.9.93: cambiar los Hz de la pantalla a los fps del vídeo (24p en una tele a 60 Hz da microtirones 3:2)
export const MATCH_FPS_MODES = ['off', 'on'];
const BUFFER_KEY = 'tgvideo_device_buffer';
const BUFFER_DEFAULTS = { mode: 'auto', startSec: 0, diskMb: 2048, dolbyAudio: 'auto', matchFps: 'off' };

export function getDeviceBufferSettings() {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(BUFFER_KEY) || '{}') || {}; } catch (_) { raw = {}; }
  const mode = BUFFER_MODES.includes(raw.mode) ? raw.mode : BUFFER_DEFAULTS.mode;
  const startSec = BUFFER_START_SECONDS.includes(Number(raw.startSec)) ? Number(raw.startSec) : BUFFER_DEFAULTS.startSec;
  const diskMb = BUFFER_DISK_MB.includes(Number(raw.diskMb)) ? Number(raw.diskMb) : BUFFER_DEFAULTS.diskMb;
  const dolbyAudio = DOLBY_AUDIO_MODES.includes(raw.dolbyAudio) ? raw.dolbyAudio : BUFFER_DEFAULTS.dolbyAudio;
  const matchFps = MATCH_FPS_MODES.includes(raw.matchFps) ? raw.matchFps : BUFFER_DEFAULTS.matchFps;
  return { mode, startSec, diskMb, dolbyAudio, matchFps };
}

export function setDeviceBufferSettings({ mode, startSec, diskMb, dolbyAudio, matchFps } = {}) {
  const cur = getDeviceBufferSettings();
  const next = {
    mode: BUFFER_MODES.includes(mode) ? mode : cur.mode,
    startSec: BUFFER_START_SECONDS.includes(Number(startSec)) ? Number(startSec) : cur.startSec,
    diskMb: BUFFER_DISK_MB.includes(Number(diskMb)) ? Number(diskMb) : cur.diskMb,
    dolbyAudio: DOLBY_AUDIO_MODES.includes(dolbyAudio) ? dolbyAudio : cur.dolbyAudio,
    matchFps: MATCH_FPS_MODES.includes(matchFps) ? matchFps : cur.matchFps,
  };
  try { localStorage.setItem(BUFFER_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}