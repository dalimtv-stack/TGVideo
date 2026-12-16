// src/sync/syncFileScan.js
// Búsqueda de los archivos de sincronización (perfiles, configuración global, overrides…) en el
// canal Perfiles::TGVideo::tgstorage.
//
// Antes solo se miraban los 100 últimos mensajes. El mismo canal recibe un log de depuración cada
// minuto (y otros archivos), así que en poco más de una hora los perfiles guardados quedaban fuera
// de esa ventana y la app dejaba de «ver» perfiles que seguían existiendo. Ahora:
//   1. Se leen los 100 últimos mensajes (lo nuevo siempre está ahí).
//   2. Se vuelven a pedir por id los archivos de sincronización ya conocidos (guardados en este equipo).
//   3. Si con eso no aparece ningún perfil (primera vez o canal muy lleno) se recorre el canal hacia
//      atrás por páginas hasta el principio (máx. MAX_PAGES). Una vez por sesión se hace también en
//      segundo plano para refrescar la lista de conocidos.
// Un tiempo de espera agotado ya no se toma como «no hay perfiles»: se devuelve null para que quien
// llama conserve lo que tenía.

const KNOWN_IDS_KEY = 'tgvideo_sync_known_ids_v1';
const PAGE = 100;
const MAX_PAGES = 30;
const MAX_KNOWN = 300;

export function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function loadKnownIds(channelId) {
  try {
    const raw = JSON.parse(localStorage.getItem(KNOWN_IDS_KEY) || 'null');
    if (raw && String(raw.channel) === String(channelId) && Array.isArray(raw.ids)) return raw.ids.filter(n => Number.isFinite(n));
  } catch (_) { /* sin localStorage */ }
  return [];
}

function saveKnownIds(channelId, ids) {
  try {
    localStorage.setItem(KNOWN_IDS_KEY, JSON.stringify({ channel: String(channelId), ids: ids.slice(0, MAX_KNOWN) }));
  } catch (_) { /* sin localStorage */ }
}

/**
 * Recorre el canal hacia atrás desde offsetId. Devuelve { messages, complete }.
 * complete=false si se agotó el tiempo o se llegó a MAX_PAGES.
 */
async function deepScan(client, peer, offsetId, pageTimeoutMs) {
  const out = [];
  let offset = offsetId;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await withTimeout(client.getMessages(peer, { limit: PAGE, offsetId: offset }), pageTimeoutMs);
    if (!page) return { messages: out, complete: false };
    out.push(...page);
    if (page.length < PAGE) return { messages: out, complete: true };
    const last = page[page.length - 1]?.id;
    if (!last || last === offset) return { messages: out, complete: true };
    offset = last;
  }
  return { messages: out, complete: false };
}

/**
 * @param {object} o
 * @param {object} o.client      TelegramClient
 * @param {object} o.peer        canal de sincronización
 * @param {string} o.channelId   id del canal (para la lista de conocidos)
 * @param {(msg) => object|null} o.toFile  convierte un mensaje en entrada de archivo (o null)
 * @param {(files: object[]) => void} [o.onBackground]  recibe la lista completa si la pasada en segundo plano encuentra más
 * @returns {Promise<object[]|null>} archivos (sin ordenar) o null si no se pudo leer nada
 */
export function createSyncFileScanner() {
  let backgroundDone = false;

  async function scan({ client, peer, channelId, toFile, onBackground, timeoutMs = 9000 }) {
    const byId = new Map();
    const add = (msgs) => {
      for (const msg of (msgs || [])) {
        if (!msg || byId.has(msg.id)) continue;
        const f = toFile(msg);
        if (f) byId.set(f.messageId, f);
      }
    };
    const hasProfile = () => [...byId.values()].some(f => f.kind === 'profile');

    const first = await withTimeout(client.getMessages(peer, { limit: PAGE }), timeoutMs);
    add(first);

    const known = loadKnownIds(channelId).filter(id => !byId.has(id));
    for (let i = 0; i < known.length; i += PAGE) {
      const got = await withTimeout(client.getMessages(peer, { ids: known.slice(i, i + PAGE) }), timeoutMs);
      add(got);
    }

    const firstFull = Array.isArray(first) && first.length >= PAGE;
    const oldest = firstFull ? first[first.length - 1]?.id : null;

    if (!first && !byId.size) return null;

    if (firstFull && oldest && !hasProfile()) {
      // No hay ningún perfil a la vista: se busca hacia atrás ahora (bloqueante)
      const { messages, complete } = await deepScan(client, peer, oldest, timeoutMs);
      add(messages);
      if (complete) backgroundDone = true;
      console.info(`[sync] Perfiles fuera de los últimos ${PAGE} mensajes: revisados ${messages.length} más (${byId.size} archivos de sincronización).`);
    } else if (firstFull && oldest && !backgroundDone) {
      // Una vez por sesión: repaso completo en segundo plano para no perder perfiles antiguos
      backgroundDone = true;
      setTimeout(async () => {
        try {
          const { messages } = await deepScan(client, peer, oldest, timeoutMs);
          const before = byId.size;
          add(messages);
          saveKnownIds(channelId, [...byId.keys()].sort((a, b) => b - a));
          if (byId.size > before) onBackground?.([...byId.values()]);
        } catch (err) {
          console.warn('[sync] Repaso del canal en segundo plano fallido:', err?.message || err);
        }
      }, 15000);
    }

    saveKnownIds(channelId, [...byId.keys()].sort((a, b) => b - a));
    return [...byId.values()];
  }

  return { scan };
}
