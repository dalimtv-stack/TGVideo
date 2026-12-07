// src/settings/global.js
import { createKV } from '../core/kv.js';

const kv = createKV();
const KEY = 'config_global_v1';
let config = {
  v: 1,
  telegram: {}, // sin valor por defecto: así no tapa lo guardado/detectado (Premium) con 'normal'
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

let lastRemotePullAt = 0;

/** Devuelve el bloque de fuentes de Eventos más reciente de los dos. */
function newerEvents(a, b) {
  if (!b || !Array.isArray(b.sources)) return a;
  if (!a || !Array.isArray(a.sources)) return b;
  return (b.updated_at || 0) > (a.updated_at || 0) ? b : a;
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
let resolveLocalReady;
/** Se resuelve (true/false) en cuanto se ha leído la configuración guardada en el equipo. */
export const globalConfigLocalReady = new Promise((resolve) => { resolveLocalReady = resolve; });

export async function loadGlobalConfig(sync) {
  const local = await kv.get(KEY).catch(() => null);
  resolveLocalReady(!!local);
  if (local) {
    config = { ...config, ...local };
    if (config.telegram?.accountType && typeof localStorage !== 'undefined') {
      localStorage.setItem('tgvideo_telegram_account_type', config.telegram.accountType);
    }
  }
  if (sync && typeof sync.pullGlobalConfig === 'function') {
    try {
      lastRemotePullAt = Date.now();
      const remote = await sync.pullGlobalConfig({ ifDifferentThanMsgId: config._syncMessageId });
      // Las fuentes de Eventos tienen su propia marca de tiempo: gana siempre la lista más reciente
      if (remote && (remote.updated_at || 0) < (config.updated_at || 0) && remote.events) {
        const merged = newerEvents(config.events, remote.events);
        if (merged !== config.events) { config.events = merged; await kv.set(KEY, config); }
      }
      if (remote && (remote.updated_at || 0) >= (config.updated_at || 0)) {
        const localEvents = config.events;
        config = { ...config, ...remote, _syncMessageId: remote._syncMessageId || config._syncMessageId };
        config.events = newerEvents(localEvents, remote.events);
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

// ---------------------------------------------------------------------------
// Fuentes de Eventos (Deportes): se guardan en la configuración global de la cuenta,
// que se sube a Telegram, para que todos los dispositivos vean los mismos canales.
// ---------------------------------------------------------------------------

/** Bloque { sources, links, guides, updated_at } guardado en la configuración global (o null). */
export function getGlobalEventSources() {
  return config.events && Array.isArray(config.events.sources) ? structuredClone(config.events) : null;
}

/** Descarga la configuración remota si hace más de `maxAgeMs` que no se comprueba. */
export async function refreshGlobalConfigIfStale(sync, maxAgeMs = 60000) {
  if (!sync || typeof sync.pullGlobalConfig !== 'function') return getGlobalConfig();
  if (Date.now() - lastRemotePullAt < maxAgeMs) return getGlobalConfig();
  return loadGlobalConfig(sync);
}

/** Guarda las fuentes de Eventos para todos los dispositivos (sube la configuración global). */
export async function saveGlobalEventSources(sync, sources, updatedAt = Date.now(), links, guides) {
  // Traer antes lo último de la nube para no pisar otros ajustes cambiados en otro dispositivo
  if (sync && typeof sync.pullGlobalConfig === 'function') {
    await loadGlobalConfig(sync).catch(() => {});
  }
  // URLs personalizadas de Eventos: viajan en el mismo bloque (misma marca de tiempo).
  // Si no se indican, se conservan las que ya hubiera para no borrarlas al guardar solo canales.
  const keepLinks = Array.isArray(links) ? links : (Array.isArray(config.events?.links) ? config.events.links : []);
  // Fuentes Guía TV: igual que las URLs, si no se indican se conservan las que hubiera
  const keepGuides = Array.isArray(guides) ? guides : (Array.isArray(config.events?.guides) ? config.events.guides : null);
  const events = {
    sources: structuredClone(Array.isArray(sources) ? sources : []),
    links: structuredClone(keepLinks),
    updated_at: updatedAt,
  };
  if (keepGuides) events.guides = structuredClone(keepGuides);
  const next = { ...config, events, updated_at: Date.now() };
  config = next;
  await kv.set(KEY, config);
  if (sync && typeof sync.pushGlobalConfig === 'function') {
    await sync.pushGlobalConfig(next);
  }
  return events;
}
