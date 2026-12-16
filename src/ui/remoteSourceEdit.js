// src/ui/remoteSourceEdit.js
// «🔗 URL» de las subidas desde una URL directa o desde Jellyfin (barra de tareas y «Subidas
// interrumpidas»): ver el enlace de origen y cambiarlo, por ejemplo si el servidor cambió de dirección,
// el enlace caducó o se eligió el archivo equivocado.
//  - Se comprueba el enlace nuevo (tamaño y nombre) antes de aplicarlo.
//  - En la cola: solo mientras la subida espera turno. El nombre final, el caption y el canal de
//    destino no cambian.
//  - Al retomar una subida interrumpida tiene que ser el mismo archivo (mismo tamaño), porque se sigue
//    desde el bloque en que se quedó.
//  - La clave API de Jellyfin nunca se muestra en el enlace.
import { resolveJellyfinItem, parseJellyfinUrl, getSavedJellyfinKey, saveJellyfinKey } from '../upload/jellyfinSource.js';
import { resolveDirectUrl } from '../upload/urlSource.js';
import { setTaskSource } from './uploadTasks.js';
import { showTaskSourceModal } from './downloadSource.js';

export const REMOTE_SOURCE_TEXTS = {
  heading: '🔗 URL de origen',
  label: 'Enlace del archivo (URL directa o Jellyfin)',
  placeholder: 'https://servidor/carpeta/Pelicula.mkv  ·  https://mi-jellyfin/web/#/details?id=…',
  help: 'Pega el enlace nuevo: URL directa al archivo o enlace de Jellyfin (de la ficha o de descarga). Se comprueba antes de guardarlo; el nombre final, el caption y el canal de destino no cambian.',
  openLabel: 'Abrir enlace',
};

/** Enlace visible del origen (sin la clave API de Jellyfin). */
export function describeRemoteSource(src) {
  if (!src) return '';
  if (src.kind === 'jellyfin') return `${String(src.baseUrl || '').replace(/\/+$/, '')}/Items/${src.itemId}/Download`;
  if (src.kind === 'url') return String(src.url || '');
  return '';
}

const looksLikeJellyfin = (text) => /\/(items|videos)\/[0-9a-f-]{32,36}(?:\/|$|\?)/i.test(text) || /[#?&](?:id|itemId)=[0-9a-f]{32}/i.test(text) || /\/web\/(?:index\.html)?#/i.test(text);

/**
 * Abre el origen nuevo. Con un enlace de Jellyfin sin clave usa la guardada para ese servidor o,
 * si no hay, la de la subida (suele ser el mismo servidor con otra dirección).
 * @returns {Promise<any>} archivo remoto (con resumeSource)
 */
export async function openRemoteSource(text, prevSource = null) {
  const value = String(text || '').trim();
  if (!/^https?:\/\//i.test(value)) throw new Error('Escribe un enlace que empiece por http:// o https://');
  if (looksLikeJellyfin(value) || (prevSource?.kind === 'jellyfin' && !/\.(mkv|mp4|avi|m4v|mov|ts|webm)(?:$|\?)/i.test(value))) {
    let parsed;
    try { parsed = parseJellyfinUrl(value); } catch (e) { throw new Error(`No es un enlace de Jellyfin válido: ${e?.message || e}`); }
    const key = parsed.apiKey ? '' : (getSavedJellyfinKey(parsed.baseUrl) || (prevSource?.kind === 'jellyfin' ? prevSource.apiKey : '') || '');
    const { file } = await resolveJellyfinItem(value, key, {
      onKeyAccepted: (baseUrl, apiKey) => { try { if (apiKey) saveJellyfinKey(baseUrl, apiKey); } catch (_) {} },
    });
    return file;
  }
  const { file } = await resolveDirectUrl(value);
  return file;
}

const fmtSize = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(2)} GB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${v} bytes`;
};

function checkSameFile(file, size) {
  if (size && Number(file.size) !== Number(size)) {
    throw new Error(`No es el mismo archivo: la subida iba con ${fmtSize(size)} y el enlace nuevo da ${fmtSize(file.size)}. Para otro archivo, descártala y súbelo desde Administración › Subir archivos.`);
  }
}

/**
 * Botón «🔗 URL» de una subida remota en la cola. `item` es el objeto que la cola le pasará a la
 * tarea al arrancar: se le cambia el archivo (y la ficha de retomar) si se guarda un enlace nuevo.
 */
export function attachRemoteSourceEditor(taskId, item) {
  const src = item?.file?.resumeSource || item?.resumeJob?.source;
  if (!item?.file?.isRemote || !src) return;
  setTaskSource(taskId, {
    url: describeRemoteSource(src),
    texts: REMOTE_SOURCE_TEXTS,
    onSave: async (text, stillQueued) => {
      const prev = item.file?.resumeSource || item.resumeJob?.source || src;
      const file = await openRemoteSource(text, prev);
      // Una subida retomada sigue por el bloque en que iba: tiene que ser el mismo archivo
      if (item.resumeJob) checkSameFile(file, item.resumeJob.size);
      if (typeof stillQueued === 'function' && !stillQueued()) throw new Error('La subida ya ha empezado: no se puede cambiar el enlace.');
      item.file = file;
      if (item.resumeJob) item.resumeJob = { ...item.resumeJob, source: file.resumeSource };
      return { url: describeRemoteSource(file.resumeSource) };
    },
  });
}

/**
 * «🔗 URL» de una subida interrumpida: ver el origen y cambiarlo antes de retomarla.
 * onChanged(source) recibe el origen nuevo ya comprobado (mismo tamaño).
 */
export function showInterruptedSourceModal({ job, source, returnFocus, onChanged }) {
  showTaskSourceModal({
    title: job.finalFilename || job.name || '',
    url: describeRemoteSource(source || job.source),
    editable: true,
    texts: {
      ...REMOTE_SOURCE_TEXTS,
      help: 'Pega el enlace nuevo del mismo archivo (por ejemplo, si el servidor cambió de dirección o el enlace caducó). Tiene que tener el mismo tamaño, porque la subida sigue donde se quedó. Se usará al pulsar «▶ Reanudar».',
    },
    returnFocus,
    onSave: async (text) => {
      const file = await openRemoteSource(text, source || job.source);
      checkSameFile(file, job.size);
      onChanged?.(file.resumeSource, file);
    },
  });
}
