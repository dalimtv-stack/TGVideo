// src/utils/devLogger.js
// Recopilador y sincronizador de logs de depuración hacia Telegram (Perfiles::TGVideo::tgstorage)
import { Api } from 'telegram';
import { isPlaybackActive } from '../core/playbackGate.js';

const DEV_LOG_KEY = 'tgvideo_dev_log_enabled';
const LOG_CHANNEL_TITLE = 'Perfiles::TGVideo::tgstorage';
const LOG_CAPTION_PREFIX = 'Log de depuración TGVideo';
const LOG_FILE_PREFIX = 'debug_log_';
const MAX_BUFFER_LINES = 400;
const logBuffer = [];
let isHooked = false;
let logInterval = null;

function pad(n) {
  return String(n).padStart(2, '0');
}

function timestamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function fileTimestamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function hookConsole() {
  if (isHooked || typeof window === 'undefined') return;
  isHooked = true;

  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalInfo = console.info;
  const originalError = console.error;

  const formatLogArg = (a) => {
    if (a === null) return "null";
    if (a === undefined) return "undefined";
    if (typeof a === "string") return a;
    if (a instanceof Error) {
      return `${a.name || "Error"}: ${a.message || ""}${a.stack ? `\n${a.stack}` : ""}`;
    }
    if (typeof a === "object") {
      if (a.message || a.name) {
        return `${a.name || "Error"}: ${a.message || ""}`;
      }
      try {
        const json = JSON.stringify(a);
        if (json && json !== "{}") return json;
      } catch (_) {}
      return String(a);
    }
    return String(a);
  };

  const pushEntry = (level, args) => {
    try {
      const msg = args.map(formatLogArg).join(" ");
      logBuffer.push(`[${timestamp()}] [${level}] ${msg}`);
      if (logBuffer.length > MAX_BUFFER_LINES) {
        logBuffer.splice(0, logBuffer.length - MAX_BUFFER_LINES);
      }
    } catch (_) {}
  };

  console.log = function (...args) {
    pushEntry('INFO', args);
    return originalLog.apply(console, args);
  };

  // console.info también entra en el log (readAhead.js escribe ahí sus resúmenes [stream])
  console.info = function (...args) {
    pushEntry('INFO', args);
    return originalInfo.apply(console, args);
  };

  console.warn = function (...args) {
    pushEntry('WARN', args);
    return originalWarn.apply(console, args);
  };

  console.error = function (...args) {
    pushEntry('ERROR', args);
    return originalError.apply(console, args);
  };

  // En el APK: cierres de la sesión anterior (Android los da al abrir), para que salgan en el log
  setTimeout(() => { reportPreviousExits().catch(() => {}); }, 0);
}

function formatExitTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * APK: escribe en el log por qué se cerró la app la última vez (falta de memoria, fallo, no respondía…)
 * y si Android cerró el motor de la web. Cada cierre se informa una sola vez.
 */
export async function reportPreviousExits() {
  const plugin = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.ExoPlayerPlugin : null;
  if (!plugin || typeof plugin.getLastExitInfo !== 'function') return;
  const res = await plugin.getLastExitInfo();
  const exits = Array.isArray(res?.exits) ? res.exits : [];
  for (const x of exits) {
    if (x.kind === 'webview') {
      console.warn(`[salud] ${formatExitTime(x.at)} se perdió el motor de la web y se reabrió la pantalla: ${x.reason}`);
    } else {
      const mem = x.pssMB || x.rssMB ? ` · memoria ${x.pssMB} MB (PSS) / ${x.rssMB} MB (RSS)` : '';
      const desc = x.description ? ` · ${x.description}` : '';
      console.warn(`[salud] ${formatExitTime(x.at)} la app se cerró: ${x.reason} · importancia ${x.importance}${mem}${desc}`);
    }
  }
}

export function isDevLogEnabled() {
  try {
    return localStorage.getItem(DEV_LOG_KEY) === 'true';
  } catch (_) {
    return false;
  }
}

export function setDevLogEnabled(enabled) {
  try {
    localStorage.setItem(DEV_LOG_KEY, enabled ? 'true' : 'false');
  } catch (_) {}
}

/** Canal donde se guardan los logs (el de sincronización de perfiles). */
async function resolveLogPeer(client, peerOf, sync) {
  if (sync?.findOrCreateSyncChannel) {
    const ch = await sync.findOrCreateSyncChannel();
    if (ch) return peerOf(ch);
  }
  for await (const dialog of client.iterDialogs({})) {
    const entity = dialog.entity;
    if (entity?.className === 'Channel' && entity.title === LOG_CHANNEL_TITLE) {
      return peerOf({ id: String(entity.id), hash: String(entity.accessHash) });
    }
  }
  return null;
}

function messageFileName(msg) {
  const attrs = msg?.media?.document?.attributes || [];
  const a = attrs.find(x => x?.className === 'DocumentAttributeFilename');
  return a?.fileName || '';
}

/**
 * Borra del canal Perfiles::TGVideo::tgstorage los logs de depuración más antiguos y deja los `keep`
 * más recientes (de todos los dispositivos). Solo toca mensajes con un archivo debug_log_*.txt.
 * Devuelve { found, deleted }.
 */
const AUTO_CLEAN_EVERY = 10; // subidas (≈ 10 min)
const AUTO_CLEAN_KEEP = 10;  // logs que se conservan en la limpieza automática

export async function cleanupOldDevLogs({ getClient, peerOf, sync, keep = 5, onProgress } = {}) {
  if (!getClient || !peerOf) throw new Error('Telegram no disponible');
  const client = await getClient();
  if (!client || !client.connected) throw new Error('Sin conexión con Telegram');
  const peer = await resolveLogPeer(client, peerOf, sync);
  if (!peer) throw new Error(`Canal ${LOG_CHANNEL_TITLE} no encontrado`);

  const logs = [];
  for await (const msg of client.iterMessages(peer, {
    search: LOG_CAPTION_PREFIX,
    filter: new Api.InputMessagesFilterDocument(),
  })) {
    const name = messageFileName(msg);
    if (name.startsWith(LOG_FILE_PREFIX)) logs.push({ id: msg.id, date: msg.date || 0 });
    if (onProgress && logs.length % 100 === 0) onProgress({ found: logs.length, deleted: 0 });
  }
  logs.sort((a, b) => (b.date - a.date) || (b.id - a.id));
  const old = logs.slice(Math.max(0, keep)).map(l => l.id);
  let deleted = 0;
  for (let i = 0; i < old.length; i += 100) {
    const batch = old.slice(i, i + 100);
    await client.deleteMessages(peer, batch, { revoke: true });
    deleted += batch.length;
    if (onProgress) onProgress({ found: logs.length, deleted });
  }
  console.info(`[devLogger] Logs de depuración: ${logs.length} encontrados, ${deleted} borrados, ${logs.length - deleted} conservados.`);
  return { found: logs.length, deleted };
}

export async function uploadDevLog({ getClient, peerOf, profile, sync }) {
  if (!getClient || !peerOf) return;
  try {
    const client = await getClient();
    if (!client || !client.connected) return;

    const targetPeer = await resolveLogPeer(client, peerOf, sync);

    if (!targetPeer) {
      console.warn('[devLogger] Canal Perfiles::TGVideo::tgstorage no encontrado para subir log.');
      return;
    }

    const deviceId = localStorage.getItem('tgvideo_device_id') || 'dev';
    const profileName = profile?.name || 'anon';
    // Capacitor.platform está obsoleto (en Capacitor 8 no existe y el APK salía como «web»): se usa getPlatform()
    const cap = typeof window !== 'undefined' ? window.Capacitor : null;
    const platform = (cap && typeof cap.getPlatform === 'function' && cap.getPlatform()) || cap?.platform || 'web';
    const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';

    const header = [
      '================================================================',
      `TGVideo Debug Log - ${timestamp()}`,
      `Perfil: ${profileName} (${profile?.id || 'n/a'})`,
      `Dispositivo: ${deviceId} | Plataforma: ${platform}`,
      `User-Agent: ${userAgent}`,
      '================================================================\n',
    ].join('\n');

    const content = header + logBuffer.join('\n');
    const filename = `debug_log_${deviceId}_${fileTimestamp()}.txt`;

    const browserFile = new File([content], filename, { type: 'text/plain' });
    const uploaded = await client.uploadFile({ file: browserFile, workers: 1 });

    await client.sendFile(targetPeer, {
      file: uploaded,
      caption: `${LOG_CAPTION_PREFIX} [${profileName} - ${deviceId}] ${timestamp()}`,
      forceDocument: true,
      attributes: [
        new Api.DocumentAttributeFilename({ fileName: filename }),
      ],
    });

    console.info('[devLogger] Log de depuración subido exitosamente a Telegram.');
  } catch (err) {
    console.warn('[devLogger] Error al subir log de depuración a Telegram:', err?.message || err);
  }
}

export function startDevLogging({ getClient, peerOf, profile, sync }) {
  stopDevLogging();
  hookConsole();
  if (!isDevLogEnabled()) return;

  console.info('[devLogger] Modo Desarrollador activo: el log se enviará cada 60 segundos a Telegram.');
  let uploads = 0;
  let lastUploadAt = 0;
  logInterval = setInterval(() => {
    if (!isDevLogEnabled()) {
      stopDevLogging();
      return;
    }
    // v0.9.85: con un vídeo abierto el log se sube cada 5 min en vez de cada minuto (subirlo es
    // cifrar y enviar a Telegram en plena película). Lo escrito no se pierde: va en la siguiente subida.
    if (isPlaybackActive() && Date.now() - lastUploadAt < 5 * 60000) return;
    lastUploadAt = Date.now();
    uploadDevLog({ getClient, peerOf, profile, sync }).then(() => {
      // Limpieza automática: un log por minuto llenaba el canal de sincronización y los perfiles
      // guardados quedaban enterrados. Cada AUTO_CLEAN_EVERY subidas se dejan los AUTO_CLEAN_KEEP más recientes.
      uploads++;
      if (uploads % AUTO_CLEAN_EVERY !== 0) return;
      return cleanupOldDevLogs({ getClient, peerOf, sync, keep: AUTO_CLEAN_KEEP })
        .catch(err => console.warn('[devLogger] Limpieza automática de logs fallida:', err?.message || err));
    }).catch(() => {});
  }, 60000);
}

export function stopDevLogging() {
  if (logInterval) {
    clearInterval(logInterval);
    logInterval = null;
  }
}
