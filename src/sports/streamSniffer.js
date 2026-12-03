// src/sports/streamSniffer.js
// Wrapper de Capacitor para StreamSnifferPlugin (APK Android TV).
// Carga una web de retransmisión en un WebView oculto nativo, captura la URL real del stream
// (.m3u8 / .mp4) y las cabeceras necesarias (Referer, Origin, User-Agent, Cookie) para ExoPlayer.

function getPlugin() {
  return window.Capacitor?.Plugins?.StreamSnifferPlugin || null;
}

function isNativeAndroid() {
  return typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
}

/** true si estamos en el APK y el plugin nativo está registrado. */
export function isSnifferAvailable() {
  return isNativeAndroid() && Boolean(getPlugin());
}

/**
 * Resuelve la señal real de una página web de retransmisión.
 * @returns {Promise<{url: string, mime: string, headers: Record<string,string>, pageUrl: string}>}
 * Lanza un Error con `code` (TIMEOUT, CANCELLED, LOAD_ERROR, ...) si no se encuentra señal.
 */
export async function resolveStream({ url, timeoutMs = 15000, userAgent = '', blockCaptured = true } = {}) {
  const plugin = getPlugin();
  if (!plugin) throw new Error('El detector de señal no está disponible en este dispositivo');

  let guard = null;
  try {
    const res = await Promise.race([
      plugin.resolve({ url, timeoutMs, userAgent, blockCaptured }),
      new Promise((_, reject) => {
        guard = setTimeout(() => {
          const err = new Error('Tiempo de espera agotado buscando la señal');
          err.code = 'TIMEOUT';
          reject(err);
        }, timeoutMs + 4000);
      }),
    ]);
    if (!res?.url) throw new Error('No se encontró ninguna señal en la página');
    return {
      url: res.url,
      mime: res.mime || (/\.m3u8/i.test(res.url) ? 'application/x-mpegURL' : 'video/mp4'),
      headers: res.headers && typeof res.headers === 'object' ? res.headers : {},
      pageUrl: res.pageUrl || url,
    };
  } finally {
    clearTimeout(guard);
  }
}

/** Cancela una búsqueda en curso y destruye el WebView oculto. */
export async function cancelSniffer() {
  try { await getPlugin()?.cancel?.(); } catch (_) {}
}

/** true si la APK instalada ya incluye la lectura de listados (scrapeLinks). */
export function isListingReaderAvailable() {
  return isSnifferAvailable() && typeof getPlugin()?.scrapeLinks === 'function';
}

/**
 * Lee todos los enlaces de una web montada con JavaScript (listados de partidos de Nuxt/Vue/React…)
 * cargándola en un WebView oculto nativo. Devuelve [{ href, text, group, live }].
 */
export async function scrapePageLinks({ url, timeoutMs = 14000, matchPattern = '' } = {}) {
  const plugin = getPlugin();
  if (typeof plugin?.scrapeLinks !== 'function') throw new Error('Lectura de listados no disponible (requiere APK nueva)');
  let guard = null;
  try {
    const res = await Promise.race([
      plugin.scrapeLinks({ url, timeoutMs, matchPattern }),
      new Promise((_, reject) => {
        guard = setTimeout(() => {
          const err = new Error('Tiempo de espera agotado leyendo la página');
          err.code = 'TIMEOUT';
          reject(err);
        }, timeoutMs + 4000);
      }),
    ]);
    const links = Array.isArray(res?.links) ? res.links : [];
    // Se adjuntan los datos de diagnóstico sin cambiar el tipo devuelto (array)
    links.finalUrl = res?.finalUrl || url;
    links.timedOut = Boolean(res?.timedOut);
    return links;
  } finally {
    clearTimeout(guard);
  }
}

/** Cancela la lectura de un listado en curso. */
export async function cancelPageLinks() {
  try { await getPlugin()?.cancelScrape?.(); } catch (_) {}
}
