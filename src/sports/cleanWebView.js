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

// Elemento a pantalla completa de referencia (la capa .live-player) para convertir coordenadas CSS de la
// app en píxeles de la vista nativa. Antes se multiplicaba siempre por el zoom de Android TV, pero desde
// Chrome/WebView 128 (zoom CSS estandarizado) getBoundingClientRect ya devuelve medidas con el zoom
// aplicado: se multiplicaba dos veces, el visor nativo empezaba más arriba y tapaba la parte de abajo de
// la barra superior (OSD cortado) y el puntero no coincidía con el sitio pulsado.
let refEl = null;
export function setCleanViewerReference(el) {
  refEl = el || null;
}

function sane(v) {
  return Number.isFinite(v) && v > 0.2 && v < 5 ? v : null;
}

/** Escala para medidas de getBoundingClientRect (p. ej. el borde inferior de la barra superior). */
function rectScale() {
  if (typeof window === 'undefined') return 1.0;
  const w = refEl?.getBoundingClientRect?.().width || document.documentElement.getBoundingClientRect().width;
  return sane(window.innerWidth / w) || getZoom();
}

/** Escala para coordenadas en píxeles de la capa (clientWidth), las que usa el puntero del mando. */
function clientScale() {
  if (typeof window === 'undefined') return 1.0;
  const w = refEl?.clientWidth;
  return (w && sane(window.innerWidth / w)) || rectScale();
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
  await plugin.open({
    url,
    top: Math.max(0, Math.round(top * rectScale())),
    script: buildViewerScript(mode),
    adHosts: AD_HOST_PATTERNS,
    // En "Solo reproductor" no se cargan imágenes de la web (banners, carteles de apuestas…)
    blockImages: mode === 'player',
  });
  return () => { for (const h of handles.splice(0)) { try { h?.remove?.(); } catch (_) {} } };
}

export function setCleanViewerTop(top) {
  const z = rectScale();
  getPlugin()?.setBounds?.({ top: Math.max(0, Math.round(top * z)) })?.catch?.(() => {});
}

/** Puntero dibujado encima del visor. scroll = true lo muestra en modo desplazamiento (azul, cuadrado). */
export function setCleanViewerCursor(x, y, visible = true, scroll = false) {
  const z = clientScale();
  getPlugin()?.setCursor?.({ x: Math.round(x * z), y: Math.round(y * z), visible, scroll })?.catch?.(() => {});
}

/** Desplaza la web arrastrando desde el puntero (dy > 0 baja la página). Requiere la APK nueva. */
export function scrollCleanViewer(x, y, dx, dy) {
  const z = clientScale();
  getPlugin()?.scroll?.({ x: Math.round(x * z), y: Math.round(y * z), dx: Math.round(dx * z), dy: Math.round(dy * z) })?.catch?.(() => {});
}

/** Página anterior dentro del visor. Devuelve true si había a dónde volver. */
export async function goBackCleanViewer() {
  try { return Boolean((await getPlugin()?.goBack?.())?.ok); } catch (_) { return false; }
}

export function tapCleanViewer(x, y) {
  const z = clientScale();
  getPlugin()?.tap?.({ x: Math.round(x * z), y: Math.round(y * z) })?.catch?.(() => {});
}

export async function closeCleanViewer() {
  try { await getPlugin()?.close?.(); } catch (_) {}
}
