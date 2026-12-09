// src/sync/resumeSync.js
// Vuelve a leer el perfil de Telegram (progreso de «Seguir viendo», favoritos…) sin tocar el arranque:
//  - al volver a la app (pestaña visible en web; evento «resume» de la APK, donde visibilitychange
//    no siempre llega en Android TV),
//  - y cada pocos minutos mientras la app sigue abierta y no se está reproduciendo nada
//    (una TV puede quedarse horas encendida y no veía lo visto en el móvil).
import { App } from '@capacitor/app';

export function registerProfileResync(run, { minGapMs = 6000, intervalMs = 4 * 60 * 1000 } = {}) {
  if (typeof document === 'undefined' || typeof run !== 'function') return;
  let last = Date.now();
  const trigger = () => {
    if (Date.now() - last < minGapMs) return;
    last = Date.now();
    try { Promise.resolve(run()).catch(() => {}); } catch (_) {}
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') trigger();
  });
  try { App?.addListener?.('resume', trigger)?.catch?.(() => {}); } catch (_) {}
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if ([...document.querySelectorAll('video')].some(v => !v.paused && !v.ended)) return;
    if (document.querySelector('.player')) return;
    if (Date.now() - last < intervalMs) return;
    trigger();
  }, 60 * 1000);
}
