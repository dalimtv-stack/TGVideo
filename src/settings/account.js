// src/settings/account.js
// Configuración de la cuenta de Telegram (Normal vs Premium) sincronizada para todos los perfiles y dispositivos.
import { getGlobalConfig, saveGlobalConfig } from './global.js';

/** Límites seguros para evitar exceder el límite de Telegram MTProto (2000 MB / 4000 MB) */
export const TELEGRAM_MAX_NORMAL_BYTES = 1950 * 1024 * 1024;   // ~1.90 GB
export const TELEGRAM_MAX_PREMIUM_BYTES = 3950 * 1024 * 1024;  // ~3.85 GB

const STORAGE_KEY = 'tgvideo_telegram_account_type';
const CONFIGURED_KEY = 'tgvideo_telegram_account_type_configured';

/**
 * Obtiene el tipo de cuenta de Telegram ('normal' | 'premium').
 * Comprueba primero la configuración global sincronizada entre dispositivos,
 * y como respaldo inmediato la clave en localStorage.
 */
export function getTelegramAccountType() {
  const globalCfg = getGlobalConfig();
  if (globalCfg?.telegram?.accountType) {
    const clean = String(globalCfg.telegram.accountType).toLowerCase();
    if (clean === 'premium' || clean === 'normal') return clean;
  }
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'premium' || saved === 'normal') return saved;
  }
  return 'normal';
}

/**
 * Indica si la cuenta activa es Telegram Premium.
 */
export function isTelegramPremium() {
  return getTelegramAccountType() === 'premium';
}

/**
 * Indica si el usuario ya ha configurado o confirmado explícitamente su tipo de cuenta de Telegram.
 */
export function hasConfiguredTelegramAccountType() {
  const globalCfg = getGlobalConfig();
  if (globalCfg?.telegram?.accountType) return true;
  if (typeof localStorage !== 'undefined') {
    return localStorage.getItem(CONFIGURED_KEY) === 'true' || localStorage.getItem(STORAGE_KEY) !== null;
  }
  return false;
}

/**
 * Guarda el tipo de cuenta de Telegram ('normal' | 'premium') para todos los perfiles y dispositivos.
 * Actualiza localStorage inmediatamente y sincroniza mediante la configuración global si sync está disponible.
 */
export async function setTelegramAccountType(type, sync = null) {
  const clean = String(type || '').toLowerCase() === 'premium' ? 'premium' : 'normal';
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, clean);
    localStorage.setItem(CONFIGURED_KEY, 'true');
  }
  const syncObj = sync || (typeof window !== 'undefined' ? window.sync : null);
  if (syncObj && typeof syncObj.pushGlobalConfig === 'function') {
    try {
      await saveGlobalConfig(syncObj, { telegramAccountType: clean });
    } catch (err) {
      console.warn('[account] Error sincronizando tipo de cuenta en Telegram:', err);
    }
  }
  return clean;
}

/**
 * Devuelve el tamaño máximo por archivo o fragmento en bytes según el tipo de cuenta.
 */
export function getTelegramMaxFileSize(type = null) {
  const t = type || getTelegramAccountType();
  return t === 'premium' ? TELEGRAM_MAX_PREMIUM_BYTES : TELEGRAM_MAX_NORMAL_BYTES;
}

/**
 * Intenta detectar automáticamente si la cuenta conectada tiene Telegram Premium mediante client.getMe().
 */
export async function detectTelegramAccountType(client) {
  try {
    if (client && typeof client.getMe === 'function') {
      const me = await client.getMe();
      if (me && typeof me.premium === 'boolean') {
        return me.premium ? 'premium' : 'normal';
      }
    }
  } catch (_) {}
  return null;
}