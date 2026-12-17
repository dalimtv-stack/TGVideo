// src/core/playbackGate.js
/**
 * ¿Se está reproduciendo un vídeo? Sirve para que el trabajo de segundo plano (fichas TMDB, portadas,
 * índices de canal, subidas del perfil y del log) no compita con el vídeo.
 *
 * v0.9.85: en la Mi TV (1,7 GB de RAM) el log mostró avisos de memoria baja de Android y pausas de
 * 1-2 s del motor de la web mientras ese trabajo seguía en marcha durante la película: la imagen se
 * congelaba aunque el búfer tenía 20-30 s por delante.
 *
 * Mira la pantalla, no un indicador: todos los reproductores (ExoPlayer, ArtPlayer, nativo) pintan
 * `.player` mientras están abiertos y lo quitan al cerrar, así que nunca se queda "reproduciendo"
 * por un cierre que no avisó. Vale igual para Web, APK y cualquier skin.
 */

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export function isPlaybackActive() {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('.player')) return true;
  return [...document.querySelectorAll('video')].some(v => !v.paused && !v.ended && v.readyState > 1);
}

/** Espera a que no haya ningún vídeo abierto. skipIf() devuelve true para seguir sin esperar. */
export async function whenNotPlaying({ skipIf = null, pollMs = 1000, signal = null } = {}) {
  while (isPlaybackActive()) {
    if (skipIf?.() || signal?.aborted) return;
    await sleep(pollMs);
  }
}

/**
 * Ejecuta fn() con setTimeout, pero si cuando toca hay un vídeo abierto lo vuelve a intentar cada
 * retryMs hasta que se cierre. Devuelve el id del temporizador activo mediante onTimer (para clearTimeout).
 */
export function timeoutWhenNotPlaying(fn, delayMs, onTimer, retryMs = 30000) {
  const fire = () => {
    if (isPlaybackActive()) { onTimer?.(setTimeout(fire, retryMs)); return; }
    fn();
  };
  const id = setTimeout(fire, delayMs);
  onTimer?.(id);
  return id;
}
