// src/sports/cleanWebView.js
// Wrapper de Capacitor para CleanWebViewPlugin (APK): visor nativo de webs de retransmisión
// que limpia la publicidad DENTRO de la web (todos los marcos) y deja solo el reproductor.
// En la versión web no existe: livePlayer usa entonces el <iframe> de siempre.
import { AD_HOST_PATTERNS, buildViewerScript } from './adShield.js';

function getPlugin() {
  return window.Capacitor?.Plugins?.CleanWebViewPlugin || null;
}

function getZoom() {
  if (typeof document === 'undefined') return 1.0;
  return parseFloat(document.documentElement.style.zoom) || 1.0;
}

/** true si estamos en la APK y el plugin nativo está registrado (requiere APK nueva). */
export function isCleanViewerAvailable() {
  const isNative = typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
  return isNative && Boolean(getPlugin());
}

/**
 * Abre la web en el visor nativo.
 * @param {{url: string, top: number, mode: 'player'|'original', onLoaded?: Function}} opts
 * @returns {Promise<Function>} función para quitar el listener de carga
 */
export async function openCleanViewer({ url, top = 0, mode = 'player', onLoaded } = {}) {
  const plugin = getPlugin();
  if (!plugin) throw new Error('Visor limpio no disponible');
  let handle = null;
  if (onLoaded && plugin.addListener) {
    try { handle = await plugin.addListener('loaded', (ev) => onLoaded(ev)); } catch (_) {}
  }
  const z = getZoom();
  await plugin.open({
    url,
    top: Math.max(0, Math.round(top * z)),
    script: buildViewerScript(mode),
    adHosts: AD_HOST_PATTERNS,
    // En "Solo reproductor" no se cargan imágenes de la web (banners, carteles de apuestas…)
    blockImages: mode === 'player',
  });
  return () => { try { handle?.remove?.(); } catch (_) {} };
}

export function setCleanViewerTop(top) {
  const z = getZoom();
  getPlugin()?.setBounds?.({ top: Math.max(0, Math.round(top * z)) })?.catch?.(() => {});
}

export function setCleanViewerCursor(x, y, visible = true) {
  const z = getZoom();
  getPlugin()?.setCursor?.({ x: Math.round(x * z), y: Math.round(y * z), visible })?.catch?.(() => {});
}

export function tapCleanViewer(x, y) {
  const z = getZoom();
  getPlugin()?.tap?.({ x: Math.round(x * z), y: Math.round(y * z) })?.catch?.(() => {});
}

export async function closeCleanViewer() {
  try { await getPlugin()?.close?.(); } catch (_) {}
}
