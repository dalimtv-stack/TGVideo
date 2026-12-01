import { createKV } from '../core/kv.js';

const kv = createKV();
const KEY = 'config_global_v1';
let config = {
  v: 1,
  telegram: { accountType: 'normal' },
  tmdb: { apiKey: '' },
  fanart: { apiKey: '' },
  tvdb: { apiKey: '', pin: '' },
  cache: { maxMb: 100 },
  updated_at: 0
};

// Carga reactiva inmediata desde IndexedDB al importar el módulo
kv.get(KEY).then(saved => {
  if (saved) {
    config = { ...config, ...saved };
    if (config.telegram?.accountType && typeof localStorage !== 'undefined') {
      localStorage.setItem('tgvideo_telegram_account_type', config.telegram.accountType);
    }
  }
}).catch(() => {});

// Respaldo reactivo desde localStorage si ya se había guardado premium previamente
if (typeof localStorage !== 'undefined') {
  const localAcct = localStorage.getItem('tgvideo_telegram_account_type');
  if (localAcct === 'premium') {
    config.telegram = { accountType: 'premium' };
  }
}

export function getGlobalConfig() { return structuredClone(config); }
export function getTmdbKey() {
  return config.tmdb?.apiKey || import.meta.env?.VITE_TMDB_DEMO_API_KEY || '';
}
export function getFanartKey() {
  return config.fanart?.apiKey || import.meta.env?.VITE_FANART_API_KEY || '';
}
export function getTvdbKey() {
  return config.tvdb?.apiKey || import.meta.env?.VITE_TVDB_API_KEY || '';
}
export function getTvdbPin() {
  return config.tvdb?.pin || import.meta.env?.VITE_TVDB_PIN || '';
}
export function isTvdbConfigured() {
  return Boolean(getTvdbKey());
}
export function getCacheMaxMb() {
  return Number(config.cache?.maxMb) || 100;
}
export async function loadGlobalConfig(sync) {
  const local = await kv.get(KEY).catch(() => null);
  if (local) {
    config = { ...config, ...local };
    if (config.telegram?.accountType && typeof localStorage !== 'undefined') {
      localStorage.setItem('tgvideo_telegram_account_type', config.telegram.accountType);
    }
  }
  if (sync && typeof sync.pullGlobalConfig === 'function') {
    try {
      const remote = await sync.pullGlobalConfig({ ifDifferentThanMsgId: config._syncMessageId });
      if (remote && (remote.updated_at || 0) >= (config.updated_at || 0)) {
        config = { ...config, ...remote, _syncMessageId: remote._syncMessageId || config._syncMessageId };
        await kv.set(KEY, config);
        if (config.telegram?.accountType && typeof localStorage !== 'undefined') {
          localStorage.setItem('tgvideo_telegram_account_type', config.telegram.accountType);
          localStorage.setItem('tgvideo_telegram_account_type_configured', 'true');
        }
      }
    } catch (error) { console.warn('[config] No se pudo descargar configuración', error); }
  }
  return getGlobalConfig();
}
export async function saveGlobalConfig(sync, options = {}) {
  const apiKey = typeof options === 'string' ? options : options.apiKey;
  const fanartApiKey = options.fanartApiKey !== undefined ? options.fanartApiKey : (config.fanart?.apiKey || '');
  const tvdbApiKey = options.tvdbApiKey !== undefined ? options.tvdbApiKey : (config.tvdb?.apiKey || '');
  const tvdbPin = options.tvdbPin !== undefined ? options.tvdbPin : (config.tvdb?.pin || '');
  const cacheMaxMb = options.cacheMaxMb !== undefined ? Number(options.cacheMaxMb) : (config.cache?.maxMb || 100);
  const telegramAccountType = options.telegramAccountType !== undefined
    ? (String(options.telegramAccountType).toLowerCase() === 'premium' ? 'premium' : 'normal')
    : (config.telegram?.accountType || (typeof localStorage !== 'undefined' && localStorage.getItem('tgvideo_telegram_account_type') === 'premium' ? 'premium' : 'normal'));

  const next = {
    ...config,
    v: 1,
    telegram: { accountType: telegramAccountType },
    tmdb: { ...config.tmdb, apiKey: typeof apiKey === 'string' ? apiKey.trim() : (config.tmdb?.apiKey || '') },
    fanart: { ...config.fanart, apiKey: typeof fanartApiKey === 'string' ? fanartApiKey.trim() : (config.fanart?.apiKey || '') },
    tvdb: {
      ...config.tvdb,
      apiKey: typeof tvdbApiKey === 'string' ? tvdbApiKey.trim() : (config.tvdb?.apiKey || ''),
      pin: typeof tvdbPin === 'string' ? tvdbPin.trim() : (config.tvdb?.pin || '')
    },
    cache: { ...config.cache, maxMb: Math.max(10, Math.min(5000, cacheMaxMb || 100)) },
    updated_at: Date.now()
  };
  if (sync && typeof sync.pushGlobalConfig === 'function') {
    await sync.pushGlobalConfig(next);
  }
  config = next;
  await kv.set(KEY, config);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('tgvideo_telegram_account_type', telegramAccountType);
    localStorage.setItem('tgvideo_telegram_account_type_configured', 'true');
  }
  return getGlobalConfig();
}