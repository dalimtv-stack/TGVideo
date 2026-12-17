// src/core/startupGate.js
/**
 * Turnos del arranque: decide CUÁNDO puede avanzar el trabajo pesado de segundo plano (leer canales,
 * TMDB, portadas de Deportes) para que no compita con la interfaz.
 *
 * - Mientras se abre un perfil y se pinta la Home (hold activo) ese trabajo espera; al soltarlo
 *   espera además SETTLE_MS para que la Home quede fluida antes de empezar.
 * - Después solo avanza cuando el mando, el teclado o el ratón llevan QUIET_MS sin usarse: así
 *   navegar por la Home no se nota más lento. MAX_QUIET_WAIT_MS evita que se quede sin turno.
 *
 * No hace peticiones ni toca la interfaz: solo espera. Vale igual para Web, APK y cualquier skin.
 * Cada espera admite skipIf(): si devuelve true se sigue sin esperar (p. ej. hay una pantalla
 * esperando precisamente a ese trabajo, como la primera carga de la videoteca).
 */

import { whenNotPlaying } from './playbackGate.js';

const SETTLE_MS = 4000;
const QUIET_MS = 1500;
const MAX_QUIET_WAIT_MS = 20000;
const HOLD_SAFETY_MS = 25000;
const POLL_MS = 250;

let holds = 0;
let settleUntil = 0;
let lastInputAt = 0;
let inputHooked = false;

const now = () => Date.now();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function hookInput() {
  if (inputHooked || typeof document === 'undefined') return;
  inputHooked = true;
  const mark = () => { lastInputAt = now(); };
  for (const ev of ['keydown', 'pointerdown', 'wheel', 'touchstart']) {
    document.addEventListener(ev, mark, { capture: true, passive: true });
  }
}
hookInput();

/**
 * Empieza una fase en la que el usuario espera algo en pantalla (abrir perfil, pintar la Home).
 * Devuelve la función que la termina; llamarla varias veces no tiene efecto. Si nadie la llama,
 * se suelta sola a los HOLD_SAFETY_MS para no bloquear el segundo plano para siempre.
 */
export function beginStartupHold(reason = '') {
  holds++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(safety);
    holds = Math.max(0, holds - 1);
    settleUntil = Math.max(settleUntil, now() + SETTLE_MS);
    console.info(`[perf] [startupGate] Fase «${reason || 'arranque'}» terminada; segundo plano en ${Math.round(SETTLE_MS / 1000)} s.`);
  };
  const safety = setTimeout(release, HOLD_SAFETY_MS);
  return release;
}

/** true mientras se abre un perfil o la Home acaba de pintarse. */
export function isStartupBusy() {
  return holds > 0 || now() < settleUntil;
}

/** Espera a que termine la fase de arranque (no mira el mando). */
export async function whenStartupSettled({ skipIf = null } = {}) {
  while (isStartupBusy()) {
    if (skipIf?.()) return;
    await sleep(POLL_MS);
  }
}

/** Espera a que termine el arranque y a que el usuario lleve un momento sin pulsar nada. */
export async function whenQuiet({ skipIf = null, maxWaitMs = MAX_QUIET_WAIT_MS } = {}) {
  await whenStartupSettled({ skipIf });
  // v0.9.85: con un vídeo abierto no avanza nada (sin límite de espera); sigue al cerrarlo
  await whenNotPlaying({ skipIf });
  const start = now();
  while (now() - lastInputAt < QUIET_MS && now() - start < maxWaitMs) {
    if (skipIf?.()) return;
    await sleep(POLL_MS);
  }
}

/**
 * Ejecuta enrich(titles, opts) por tandas, esperando turno (whenQuiet) antes de cada una. Mantiene
 * el progreso global (d de total) y respeta opts.signal. enrich es metadata/tmdb.js enrichTitles.
 */
export async function enrichInQuietBatches(enrich, titles, { batchSize = 12, skipIf = null, onProgress, ...opts } = {}) {
  const total = titles.length;
  for (let i = 0; i < total; i += batchSize) {
    if (opts.signal?.aborted) return;
    await whenQuiet({ skipIf });
    if (opts.signal?.aborted) return;
    const offset = i;
    await enrich(titles.slice(i, i + batchSize), { ...opts, onProgress: (d) => onProgress?.(offset + d, total) });
  }
}
