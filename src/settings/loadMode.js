// src/settings/loadMode.js
// «Modo de carga» de este dispositivo: cuánto trabajo en paralelo hace TGVideo con Telegram.
// En televisores modestos (Xiaomi MiTV, Fire TV…) 8 descargas a la vez + 3-4 Workers de descifrado
// compiten por la CPU con el decodificador de vídeo/audio y se pierden fotogramas aunque sobre búfer.
// Se guarda solo en este equipo (localStorage), como el búfer.
// v0.9.92: más CONEXIONES por modo (normal 8, leve 5, suave 4; antes 4/3/2). Los logs mostraban ~1-1,5 MB/s
// por conexión con Telegram: la velocidad total la marca el número de conexiones, no las descargas a la vez.
// El coste de CPU va por MB descargado (descifrado), no por conexión, así que el modo suave sigue igual de ligero.
//
//   normal → lo de siempre (máxima velocidad)
//   leve   → recorte moderado
//   suave  → lo mínimo razonable: prioriza que el vídeo vaya fluido sobre la velocidad de descarga
//
// Quien lo usa: player/readAhead.js (descargas del reproductor), player/tgSenderPool.js (conexiones
// por DC), core/igeWorkerPool.js (Workers de descifrado), ui/adminUpload.js (subidas) y
// ui/multiPartDownload.js (descargas por partes).
// aheadChunks (v0.9.80): trozos de 512 KB que readAhead.js guarda en MEMORIA por delante (80 ≈ 40 MB,
// 60 ≈ 30 MB, 40 ≈ 20 MB). En teles con 1-2 GB de RAM menos memoria ocupada = menos tirones; con el búfer
// «Archivo temporal» el colchón grande ya está en disco. Los ajustes manuales de desarrollador
// (localStorage 'tgvideo_tune' / window.__tgTune) siguen mandando sobre esto.

const KEY = 'tgvideo_device_load_mode';

export const LOAD_MODES = ['normal', 'leve', 'suave'];

export const LOAD_MODE_PROFILES = {
  normal: { label: 'Modo normal', concurrency: 12, connections: 8, decryptWorkers: 4, uploadWorkers: 4, partChunks: 4, aheadChunks: 80 },
  leve:   { label: 'Modo leve',   concurrency: 6,  connections: 5, decryptWorkers: 2, uploadWorkers: 3, partChunks: 3, aheadChunks: 60 },
  suave:  { label: 'Modo suave',  concurrency: 4,  connections: 4, decryptWorkers: 1, uploadWorkers: 2, partChunks: 2, aheadChunks: 40 },
};

export function getLoadMode() {
  try {
    const v = localStorage.getItem(KEY);
    return LOAD_MODES.includes(v) ? v : 'normal';
  } catch (_) {
    return 'normal';
  }
}

export function setLoadMode(mode) {
  const m = LOAD_MODES.includes(mode) ? mode : 'normal';
  try {
    if (m === 'normal') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, m);
  } catch (_) { /* sin localStorage */ }
  return m;
}

/** Límites del modo actual (o del indicado). */
export function getLoadProfile(mode = getLoadMode()) {
  return LOAD_MODE_PROFILES[mode] || LOAD_MODE_PROFILES.normal;
}
