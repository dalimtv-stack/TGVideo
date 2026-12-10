// src/upload/mixedContent.js
// Servidores http:// (Jellyfin casero, enlaces directos) desde la web servida por https://.
//
// El navegador bloquea por defecto las lecturas (fetch) de http:// desde una página https://
// («contenido mixto activo»); las imágenes no, por eso una portada http sí se ve. Ningún código de
// la página puede saltarse ese bloqueo, pero el usuario sí puede permitirlo para esta web:
//   - Chrome / Edge / Brave (PC y Android): candado → Configuración del sitio → Contenido no seguro → Permitir.
//   - Firefox: escudo/candado → Desactivar la protección de contenido mixto (o about:config).
//   - Safari (iPhone/iPad/Mac): no lo permite; usar la APK o un Jellyfin con https.
// Por eso ya no se rechaza de antemano: se intenta la conexión y, si el navegador la bloquea,
// se explica cómo permitirlo. La APK no tiene este límite.
import { isNativeAndroid } from './remoteFile.js';

/** true si esta web es https, la URL es http y no estamos en la APK. */
export function isMixedContent(url) {
  return typeof location !== 'undefined' && location.protocol === 'https:'
    && /^http:\/\//i.test(String(url || '')) && !isNativeAndroid();
}

/** Instrucciones según el navegador para permitir http:// en esta web. */
export function mixedContentHelp(what = 'El servidor') {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const host = typeof location !== 'undefined' ? location.host : 'esta web';
  const isFirefox = /firefox|fxios/i.test(ua);
  const isSafari = /safari/i.test(ua) && !/chrome|crios|chromium|edg|opr|android/i.test(ua);
  const isIOS = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1);
  let steps;
  if (isIOS || isSafari) {
    steps = 'Safari (y cualquier navegador de iPhone/iPad) no permite desbloquearlo. Hazlo desde la APK, desde Chrome/Edge en un PC, o activa https en tu Jellyfin.';
  } else if (isFirefox) {
    steps = `En Firefox: pulsa el candado de la barra de direcciones → «Conexión segura» → «Desactivar la protección por ahora» y vuelve a pulsar Analizar. Si no aparece, en about:config pon security.mixed_content.block_active_content en false.`;
  } else {
    steps = `En Chrome/Edge: pulsa el icono a la izquierda de la dirección (${host}) → «Configuración del sitio» → «Contenido no seguro» → «Permitir». Recarga la página y vuelve a pulsar Analizar. Solo afecta a esta web.`;
  }
  return `${what} usa http:// y esta web https://, y el navegador ha bloqueado la conexión. ${steps}`;
}

/**
 * Convierte un fallo de red en el mensaje adecuado: si la URL es http desde https, casi seguro es
 * el bloqueo de contenido mixto (o, si ya está permitido, CORS); si no, devuelve fallbackMsg.
 */
export function networkErrorFor(url, fallbackMsg, what) {
  return new Error(isMixedContent(url) ? `${mixedContentHelp(what)} Si ya lo has permitido, revisa en Jellyfin › Panel › Redes que el servidor acepta conexiones desde esta web (CORS).` : fallbackMsg);
}
