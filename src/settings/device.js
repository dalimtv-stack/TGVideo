// src/settings/device.js
// Configuración por dispositivo (almacenada localmente en localStorage, específica de este equipo)

export const DEFAULT_POSTER_SIZE = 480;
export const DEFAULT_POSTER_QUALITY = 0.72;

/** Límites seguros para evitar exceder el límite de Telegram MTProto (2000 MB / 4000 MB) */
export const TELEGRAM_MAX_NORMAL_BYTES = 1950 * 1024 * 1024;   // ~1.90 GB
export const TELEGRAM_MAX_PREMIUM_BYTES = 3950 * 1024 * 1024;  // ~3.85 GB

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

/**
 * Obtiene el tipo de cuenta de Telegram configurado para subidas en este equipo ('normal' o 'premium').
 */
export function getTelegramAccountType() {
  if (typeof localStorage === 'undefined') return 'normal';
  const saved = localStorage.getItem('tgvideo_telegram_account_type');
  return saved === 'premium' ? 'premium' : 'normal';
}

/**
 * Guarda el tipo de cuenta de Telegram para subidas en este equipo.
 */
export function setTelegramAccountType(type) {
  if (typeof localStorage === 'undefined') return;
  const clean = String(type || '').toLowerCase() === 'premium' ? 'premium' : 'normal';
  localStorage.setItem('tgvideo_telegram_account_type', clean);
}

/**
 * Devuelve el tamaño máximo por archivo o trozo en bytes según el tipo de cuenta.
 */
export function getTelegramMaxFileSize(type) {
  const t = type || getTelegramAccountType();
  return t === 'premium' ? TELEGRAM_MAX_PREMIUM_BYTES : TELEGRAM_MAX_NORMAL_BYTES;
}

/**
 * Indica si el usuario ya ha configurado o confirmado explícitamente su tipo de cuenta de Telegram.
 */
export function hasConfiguredTelegramAccountType() {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem("tgvideo_telegram_account_type") !== null;
}

/**
 * Intenta detectar automáticamente si la cuenta conectada tiene Telegram Premium mediante client.getMe().
 */
export async function detectTelegramAccountType(client) {
  try {
    if (client && typeof client.getMe === "function") {
      const me = await client.getMe();
      if (me && typeof me.premium === "boolean") {
        return me.premium ? "premium" : "normal";
      }
    }
  } catch (_) {}
  return null;
}
