// src/settings/loadMode.js
// Modo de carga del equipo (Ajustes > Reproducción > «Carga del equipo»). Se guarda por dispositivo
// (localStorage), no en el perfil: un Fire TV justo de CPU puede ir en «suave» y el PC en «normal».
//
// Cada modo limita a la vez:
//   - concurrency:    descargas simultáneas por archivo al reproducir (player/readAhead.js)
//   - connections:    conexiones por DC del pool de descarga (player/tgSenderPool.js)
//   - decryptWorkers: Web Workers de descifrado AES-IGE (core/igeWorkerPool.js; se aplica al abrir la app)
//   - uploadWorkers:  partes que se suben a la vez a Telegram (ui/adminUpload.js)
//   - partChunks:     trozos a la vez al descargar un vídeo por partes (ui/multiPartDownload.js)
// «Normal» deja los valores de siempre (los propios módulos ponen el máximo). Sin DOM.

const KEY = 'tgvideo_load_mode_v1';

export const LOAD_MODES = ['normal', 'leve', 'suave'];

export const LOAD_MODE_PROFILES = {
  normal: { label: 'Normal', concurrency: 8, connections: 4, decryptWorkers: 4, uploadWorkers: 4, partChunks: 4 },
  leve:   { label: 'Leve',   concurrency: 4, connections: 3, decryptWorkers: 2, uploadWorkers: 3, partChunks: 2 },
  suave:  { label: 'Suave',  concurrency: 2, connections: 2, decryptWorkers: 1, uploadWorkers: 2, partChunks: 1 },
};

const DEFAULT_MODE = 'normal';
let cached = null;

function readStored() {
  try { return localStorage.getItem(KEY) || ''; } catch (_) { return ''; }
}

/** Modo actual de este equipo ('normal' | 'leve' | 'suave'). */
export function getLoadMode() {
  if (cached) return cached;
  const v = readStored();
  cached = LOAD_MODES.includes(v) ? v : DEFAULT_MODE;
  return cached;
}

/** Guarda el modo de este equipo. Valores desconocidos vuelven a «normal». */
export function setLoadMode(mode) {
  const m = LOAD_MODES.includes(mode) ? mode : DEFAULT_MODE;
  const changed = m !== getLoadMode();
  cached = m;
  try { localStorage.setItem(KEY, m); } catch (_) {}
  if (changed) {
    console.info(`[loadMode] Modo de carga: ${LOAD_MODE_PROFILES[m].label}`);
    try { window.dispatchEvent(new CustomEvent('tgvideo:load-mode', { detail: { mode: m } })); } catch (_) {}
  }
  return m;
}

/** Límites del modo actual (copia: quien la use no puede cambiar la tabla). */
export function getLoadProfile() {
  return { mode: getLoadMode(), ...LOAD_MODE_PROFILES[getLoadMode()] };
}
