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
 * @param {{url: string, top: number, mode: 'player'|'original', onLoaded?: Function, onNavigated?: Function}} opts
 *   onNavigated({ url, canGoBack }) se llama al cambiar de página dentro del visor (APK nueva).
 * @returns {Promise<Function>} función para quitar los listeners
 */
export async function openCleanViewer({ url, top = 0, mode = 'player', onLoaded, onNavigated } = {}) {
  const plugin = getPlugin();
  if (!plugin) throw new Error('Visor limpio no disponible');
  const handles = [];
  if (onLoaded && plugin.addListener) {
    try { handles.push(await plugin.addListener('loaded', (ev) => onLoaded(ev))); } catch (_) {}
  }
  if (onNavigated && plugin.addListener) {
    try { handles.push(await plugin.addListener('navigated', (ev) => onNavigated(ev || {}))); } catch (_) {}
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
  return () => { for (const h of handles.splice(0)) { try { h?.remove?.(); } catch (_) {} } };
}

export function setCleanViewerTop(top) {
  const z = getZoom();
  getPlugin()?.setBounds?.({ top: Math.max(0, Math.round(top * z)) })?.catch?.(() => {});
}

/** Puntero dibujado encima del visor. scroll = true lo muestra en modo desplazamiento (azul, cuadrado). */
export function setCleanViewerCursor(x, y, visible = true, scroll = false) {
  const z = getZoom();
  getPlugin()?.setCursor?.({ x: Math.round(x * z), y: Math.round(y * z), visible, scroll })?.catch?.(() => {});
}

/** Desplaza la web arrastrando desde el puntero (dy > 0 baja la página). Requiere la APK nueva. */
export function scrollCleanViewer(x, y, dx, dy) {
  const z = getZoom();
  getPlugin()?.scroll?.({ x: Math.round(x * z), y: Math.round(y * z), dx: Math.round(dx * z), dy: Math.round(dy * z) })?.catch?.(() => {});
}

/** Página anterior dentro del visor. Devuelve true si había a dónde volver. */
export async function goBackCleanViewer() {
  try { return Boolean((await getPlugin()?.goBack?.())?.ok); } catch (_) { return false; }
}

export function tapCleanViewer(x, y) {
  const z = getZoom();
  getPlugin()?.tap?.({ x: Math.round(x * z), y: Math.round(y * z) })?.catch?.(() => {});
}

export async function closeCleanViewer() {
  try { await getPlugin()?.close?.(); } catch (_) {}
}
