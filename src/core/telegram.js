// src/core/telegram.js
// Suprimir alerts intrusivos de GramJS (ej. TypeNotFoundError / Missing MTProto Entity ID 0)
if (typeof window !== 'undefined') {
  const origAlert = window.alert;
  window.alert = function (msg, ...args) {
    const text = String(msg || '');
    if (text.includes('Missing MTProto Entity') || text.includes('TL definition')) {
      console.warn('[GramJS alert interceptado y suprimido]:', text);
      return;
    }
    return origAlert ? origAlert.apply(this, [msg, ...args]) : undefined;
  };
}

import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import bigInt from 'big-integer';
import { fastTransportOptions } from './tgFastTransport.js';
import { installTgStatus } from './tgStatus.js';

// Estado Telegram (Ajustes > Desarrollador): registra esperas por flood, reducción de velocidad,
// timeouts y reconexiones desde el arranque. Ver core/tgStatus.js.
installTgStatus();

export function safeBigInt(val, fallback = '0') {
  if (val === null || val === undefined || val === '' || val === 'undefined' || val === 'null' || val === 'NaN') {
    return bigInt(fallback);
  }
  try {
    return bigInt(val);
  } catch (_) {
    return bigInt(fallback);
  }
}

export function getStoredApiCredentials() {
  const envId = Number(import.meta.env.VITE_API_ID);
  const envHash = import.meta.env.VITE_API_HASH;

  const localId = Number(localStorage.getItem('tg_api_id'));
  const localHash = localStorage.getItem('tg_api_hash');

  const finalId = (!isNaN(envId) && envId > 0)
    ? envId
    : ((!isNaN(localId) && localId > 0) ? localId : null);

  const finalHash = (envHash && String(envHash).trim())
    ? String(envHash).trim()
    : ((localHash && String(localHash).trim()) ? String(localHash).trim() : null);

  return { apiId: finalId, apiHash: finalHash };
}

let client = null;
let isReconnecting = false;

/**
 * Limpia y recicla los senders exportados hacia los Data Centers de medios (DC 2, DC 4, etc.)
 * Evita el bloqueo conocido de GramJS donde un sender secundario desconectado no puede reconectar ni reenviar autenticación.
 */
// Límite para cerrar una conexión de descarga. Si el socket se ha quedado colgado, GramJS no
// termina nunca el disconnect(): antes se esperaba sin límite y el vídeo se quedaba para siempre
// en «Localizando archivo…» hasta reiniciar la app (log del 09/12 01:21: «Disconnecting… vesta-1»
// sin el «connection closed» de después).
const SENDER_DISCONNECT_MS = 2500;
const CONNECT_MS = 20000;
const LOCATE_MS = 15000;

function raceTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms); });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

export async function resetExportedSenders(tgClient = client) {
  if (!tgClient) return;
  try {
    if (tgClient._exportedSenderReleaseTimeouts) {
      for (const t of tgClient._exportedSenderReleaseTimeouts.values()) {
        try { clearTimeout(t); } catch (_) {}
      }
      tgClient._exportedSenderReleaseTimeouts.clear();
    }
    if (tgClient._exportedSenderPromises) {
      const promises = Array.from(tgClient._exportedSenderPromises.values());
      tgClient._exportedSenderPromises.clear();
      // En paralelo y con límite: una conexión colgada ya no bloquea la apertura del vídeo.
      await Promise.allSettled(promises.map(async (p) => {
        const s = await Promise.race([p, Promise.resolve(null)]).catch(() => null);
        if (s && typeof s.disconnect === 'function') {
          await raceTimeout(s.disconnect(), SENDER_DISCONNECT_MS, 'cerrar conexión de descarga').catch(() => {
            console.warn('[telegram] Una conexión de descarga no se cerró a tiempo; se abandona.');
          });
        }
      }));
    }
  } catch (err) {
    console.warn('[telegram] Error reseteando senders de streaming:', err);
  }
}

/**
 * Asegura que el cliente de Telegram esté conectado.
 * Si la conexión se ha perdido (ej. tras error MTProto o suspensión de red), reconecta automáticamente.
 */
export async function ensureConnected(tgClient = client, { forceResetSenders = false } = {}) {
  if (!tgClient) return null;
  if (forceResetSenders) {
    await resetExportedSenders(tgClient);
  }
  if (tgClient.connected) return tgClient;
  if (isReconnecting) {
    await new Promise(r => setTimeout(r, 600));
    return tgClient;
  }
  isReconnecting = true;
  try {
    console.warn('[telegram] Conexión perdida, reconectando cliente Telegram...');
    await raceTimeout(tgClient.connect(), CONNECT_MS, 'reconexión');
    console.info('[telegram] Cliente Telegram reconectado con éxito.');
  } catch (err) {
    console.warn('[telegram] Error durante la reconexión:', err?.message || err);
  } finally {
    isReconnecting = false;
  }
  return tgClient;
}

/** Rehace la conexión principal aunque GramJS crea que sigue conectada (socket muerto sin aviso). */
async function forceReconnect(tgClient) {
  console.warn('[telegram] Telegram no responde: se rehace la conexión principal.');
  try { await raceTimeout(tgClient.disconnect(), SENDER_DISCONNECT_MS, 'desconexión'); } catch (_) {}
  try { await raceTimeout(tgClient.connect(), CONNECT_MS, 'reconexión'); } catch (err) {
    console.warn('[telegram] Error rehaciendo la conexión:', err?.message || err);
  }
}

/**
 * Localiza el mensaje de un vídeo para reproducirlo, sin quedarse colgado.
 * Cada paso tiene un límite; si Telegram no contesta se rehace la conexión y se reintenta una vez.
 * Si tampoco responde, lanza un error visible en vez de dejar «Localizando archivo…» para siempre.
 * Devuelve { peer, msg }.
 */
export async function locateVideoMessage(tgClient, { targetChannel, realChannelId, messageId, peerOf } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await raceTimeout(ensureConnected(tgClient, { forceResetSenders: attempt === 1 }), CONNECT_MS, 'conexión');
      let peer = null;
      try { if (peerOf) peer = await raceTimeout(peerOf(targetChannel), LOCATE_MS, 'canal'); } catch (_) {}
      if (!peer || (!peer.accessHash && !peer.chatId && !peer.channelId)) {
        try {
          peer = await raceTimeout(tgClient.getInputEntity(realChannelId), LOCATE_MS, 'canal');
        } catch (entityErr) {
          if (/^Timeout/.test(entityErr?.message || '')) throw entityErr;
          console.warn('[telegram] Error resolviendo peer con getInputEntity', entityErr);
          if (peerOf) peer = await raceTimeout(peerOf(targetChannel), LOCATE_MS, 'canal');
        }
      }
      const res = await raceTimeout(tgClient.getMessages(peer, { ids: [messageId] }), LOCATE_MS, 'mensaje');
      return { peer, msg: res?.[0] || null };
    } catch (err) {
      lastErr = err;
      if (!/^Timeout/.test(err?.message || '')) throw err;
      console.warn(`[telegram] Localizar archivo: sin respuesta (${err.message}), intento ${attempt}/2.`);
      if (attempt < 2) await forceReconnect(tgClient);
    }
  }
  throw new Error('Telegram no responde ahora mismo. Cierra y vuelve a abrir el vídeo en unos segundos.');
}

let readyPromise = null;

/**
 * Crea / recupera el cliente de Telegram.
 * Maneja login por teléfono + código + 2FA y guarda la sesión en localStorage.
 */
// Errores que significan que la sesión ya NO es válida (solo estos llevan a iniciar sesión de nuevo).
const AUTH_LOST_RE = /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_PERM_EMPTY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED|SESSION_PASSWORD_NEEDED/i;
const AUTH_CHECK_ATTEMPTS = 6;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function withTimeoutMs(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Conecta y comprueba la sesión guardada distinguiendo «sesión inválida» de «Telegram con problemas».
 * Devuelve 'authorized', 'unauthorized' o 'unavailable'.
 */
async function checkSessionWithRetries(tgClient, setStatus) {
  let lastErr = null;
  for (let attempt = 1; attempt <= AUTH_CHECK_ATTEMPTS; attempt++) {
    try {
      if (!tgClient.connected) await withTimeoutMs(tgClient.connect(), 20000, 'conexión');
      await withTimeoutMs(tgClient.invoke(new Api.updates.GetState()), 20000, 'comprobar sesión');
      return 'authorized';
    } catch (err) {
      lastErr = err;
      const msg = String(err?.errorMessage || err?.message || err);
      if (AUTH_LOST_RE.test(msg) || err?.code === 401) return 'unauthorized';
      console.warn(`[telegram] Comprobación de sesión fallida (intento ${attempt}/${AUTH_CHECK_ATTEMPTS}): ${msg}`);
      if (attempt < AUTH_CHECK_ATTEMPTS) {
        if (typeof setStatus === 'function') setStatus(`Telegram va lento, reintentando (${attempt}/${AUTH_CHECK_ATTEMPTS - 1})…`);
        await sleep(Math.min(2000 * attempt, 8000));
      }
    }
  }
  console.warn('[telegram] Telegram no responde; se conserva la sesión sin pedir login.', lastErr);
  return 'unavailable';
}

export function createTelegramClient({
  promptPhone,
  promptCode,
  promptPassword,
  promptApiCredentials,
  onError,
  onStatus,
} = {}) {
  const setStatus = typeof onStatus === 'function' ? onStatus : null;
  async function connect() {
    if (client && client.connected) return client;

    let { apiId, apiHash } = getStoredApiCredentials();

    if (!apiId || !apiHash) {
      if (typeof promptApiCredentials === 'function') {
        const creds = await promptApiCredentials();
        if (creds && creds.apiId && creds.apiHash) {
          apiId = Number(creds.apiId);
          apiHash = String(creds.apiHash).trim();
          localStorage.setItem('tg_api_id', String(apiId));
          localStorage.setItem('tg_api_hash', apiHash);
        }
      }
    }

    if (!apiId || !apiHash) {
      throw new Error('No se han configurado API ID y API Hash. Añádelos en los Secrets de GitHub o introdúcelos en la app.');
    }

    const sessionStr = localStorage.getItem('tg_session') || '';
    const session = new StringSession(sessionStr);

    // Reintento tras un fallo: soltar el cliente anterior para no dejar conexiones colgadas.
    if (client) { try { await client.disconnect(); } catch (_) {} }

    client = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
      useWSS: true,
      // Transporte rápido (descifrado nativo/optimizado y WebSocket sin copias cuadráticas). Lo heredan
      // también las conexiones extra de tgSenderPool.js. Desactivable con tgvideo_fast_crypto = '0'.
      ...fastTransportOptions(),
    });

    // Con sesión guardada, comprobar la autorización NOSOTROS antes de client.start().
    // GramJS (checkAuthorization) trata CUALQUIER error como «no autorizado»: si Telegram responde
    // -500 «No workers running» o un timeout justo al arrancar, pedía el teléfono otra vez y obligaba
    // a registrar el dispositivo de nuevo. Ahora solo se pide login si Telegram dice de verdad que
    // la sesión no vale; si el problema es temporal se reintenta y la sesión se conserva.
    if (sessionStr) {
      const status = await checkSessionWithRetries(client, setStatus);
      if (status === 'authorized') {
        localStorage.setItem('tg_session', client.session.save());
        return client;
      }
      if (status === 'unavailable') {
        throw new Error('Telegram no responde ahora mismo (problema temporal de sus servidores). Tu sesión se conserva: vuelve a intentarlo en un momento.');
      }
      // status === 'unauthorized': la sesión fue cerrada o revocada → login normal.
    }

    await client.start({
      phoneNumber: async () => {
        if (typeof promptPhone === 'function') return (await promptPhone()) || '';
        return prompt('Teléfono con prefijo (+34...)') || '';
      },
      phoneCode: async () => {
        if (typeof promptCode === 'function') return (await promptCode()) || '';
        return prompt('Código recibido en Telegram') || '';
      },
      password: async () => {
        if (typeof promptPassword === 'function') return (await promptPassword()) || '';
        return prompt('Contraseña de verificación en dos pasos (2FA)') || '';
      },
      onError: (err) => {
        console.error('[telegram]', err);
        if (typeof onError === 'function') onError(err);
      },
    });

    // Guardar sesión
    localStorage.setItem('tg_session', client.session.save());
    return client;
  }

  readyPromise = connect();

  return {
    /** Promesa que se resuelve cuando el cliente está listo */
    ready: () => readyPromise,

    /** Devuelve el cliente (después de await ready()) */
    getClient: () => client,

    /** Helper para InputPeerChannel o InputPeerChat (compatible con canales externos, temas y grupos) */
    peerOf: (ch) => {
      if (!ch) return null;
      const rawId = String(ch.tgChannelId || ch.channelId || ch.id || "").split("_top_")[0].trim();
      const cleanId = rawId.replace(/^-100/, "").replace(/^-/, "");
      const hash = ch.accessHash || ch.hash;
      const cleanHash = (hash && hash !== 'undefined' && hash !== 'null') ? String(hash) : '0';
      const isBasicGroup = ch.className === "Chat" || (ch.isGroup && (!hash || cleanHash === '0'));
      if (isBasicGroup) {
        return new Api.InputPeerChat({
          chatId: safeBigInt(rawId.replace(/^-/, "")),
        });
      }
      return new Api.InputPeerChannel({
        channelId: safeBigInt(cleanId || "0"),
        accessHash: safeBigInt(cleanHash),
      });
    },

    /** Asegura reconexión si se pierde la conexión */
    ensureConnected: () => ensureConnected(client),

    resetExportedSenders: () => resetExportedSenders(client),

    /** ¿Hay sesión guardada? */
    hasSession: () => !!localStorage.getItem('tg_session'),

    /** Cerrar sesión */
    logout: async () => {
      try {
        if (client) await client.invoke(new Api.auth.LogOut());
      } catch (_) {}
      localStorage.removeItem('tg_session');
      client = null;
      readyPromise = null;
    },
  };
}
