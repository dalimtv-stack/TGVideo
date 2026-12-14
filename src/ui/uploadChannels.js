// src/ui/uploadChannels.js
// Desplegable "Canal tgstorage de destino" de Administración › Subir archivos.
// Lo usan el formulario normal (películas/series) y el de deportes.
import { loadLibrary } from '../library/channels.js';

const UPLOAD_CATEGORIES = ['Películas', 'Series', 'Deportes', 'Música'];
// Canal interno de la agenda de Eventos: guarda JSON, no vídeos. Nunca es destino de una subida.
const EVENTS_STORAGE_RE = /^\s*eventos\s*::\s*deportes\s*::\s*tgstorage\s*$/i;

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function isEventsStorageChannel(ch) {
  return EVENTS_STORAGE_RE.test(String(ch?.title || ''));
}

/** Canales propios tgstorage válidos para subir (opcionalmente solo de una categoría). */
export async function listUploadChannels(client, onlyCategory = null) {
  const channels = await loadLibrary(client);
  return (channels || []).filter(c => !c.isExternal && c.category
    && UPLOAD_CATEGORIES.includes(c.category)
    && !isEventsStorageChannel(c)
    && (!onlyCategory || c.category === onlyCategory));
}

/**
 * Rellena el <select> de canales.
 * @param {string} selectId
 * @param {object} client
 * @param {string} [preferredCat]  categoría que se selecciona por defecto
 * @param {object} [opts]
 * @param {string} [opts.onlyCategory]  muestra solo esa categoría (p. ej. 'Deportes')
 * @param {string} [opts.selectedId]    canal que se deja seleccionado si existe
 * @param {string} [opts.emptyText]     texto si no hay canales
 * @returns {Promise<object[]>} canales listados
 */
export async function populateChannelSelect(selectId, client, preferredCat = 'Películas', opts = {}) {
  const select = document.getElementById(selectId);
  if (!select) return [];
  try {
    const list = await listUploadChannels(client, opts.onlyCategory || null);
    if (!document.body.contains(select)) return list;
    if (!list.length) {
      select.innerHTML = `<option value="">${esc(opts.emptyText || 'No se encontraron canales ::tgstorage')}</option>`;
      return list;
    }
    const wanted = opts.selectedId && list.some(c => String(c.id) === String(opts.selectedId)) ? String(opts.selectedId) : null;
    let preferredDone = false;
    select.innerHTML = list.map(c => {
      let sel = false;
      if (wanted) sel = String(c.id) === wanted;
      else if (!preferredDone && c.category === preferredCat) { sel = true; preferredDone = true; }
      return `<option value="${esc(c.id)}" data-macro="${c.macro ? 'true' : 'false'}" data-category="${esc(c.category || '')}" data-group="${esc(c.group || '')}" data-name="${esc(c.name || '')}" ${sel ? 'selected' : ''}>${esc(c.title)} (${esc(c.category)}${c.macro ? ' · Macro' : ''})</option>`;
    }).join('');
    return list;
  } catch (err) {
    console.warn('[upload] Error cargando canales', err);
    select.innerHTML = '<option value="">Error cargando canales</option>';
    return [];
  }
}
