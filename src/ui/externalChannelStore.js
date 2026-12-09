// src/ui/externalChannelStore.js
/**
 * ÚNICA fuente de los títulos de un canal externo.
 *
 * Por qué existe: antes la pestaña Externo podía mostrar tres copias distintas de un mismo
 * canal: la caché en memoria, la reconstrucción desde ext_files_<id> y una copia ANTIGUA que
 * venía de la biblioteca principal (TITLES_CACHE / library_v2.titles). Esa copia antigua se
 * usaba cuando la caché en memoria se vaciaba (p. ej. tras una actualización), así que al salir
 * del canal y volver a entrar reaparecía la agrupación de antes del escaneo.
 *
 * Ahora los títulos de un canal externo salen siempre de aquí:
 *   memoria → vídeos guardados en este equipo → copia del canal en la videoteca → vacío
 * y siempre se construyen con el mismo agrupador a partir de fichas rehechas desde los datos
 * en bruto, de modo que con los mismos datos se obtiene siempre la misma agrupación.
 */
import { createKV } from '../core/kv.js';
import { loadOverrides } from '../metadata/overrides.js';
import { buildTitlesForExternalChannel } from './externalTitlesBuilder.js';
import { EXT_CHANNEL_TITLES_CACHE, clearExternalChannelCache, loadSeriesMovesAsync } from './externalTitlesCache.js';
import { normalizeExternalFiles } from '../library/externalFileRecord.js';
import { findExternalSnapshot, adoptExternalSnapshot, schedulePublishExternal, refreshExternalFromRemote } from '../sync/externalIndex.js';

const kv = createKV();
const LIB_KEY = 'library_v2';
const loading = new Map();

export const externalChannelId = (ch) => String(ch?.id ?? ch?.channelId ?? ch ?? '').replace(/^ext-/, '').trim();

export function getCachedExternalTitles(ch) {
  const id = externalChannelId(ch);
  const t = EXT_CHANNEL_TITLES_CACHE.get(id) || EXT_CHANNEL_TITLES_CACHE.get(`ext-${id}`);
  return Array.isArray(t) && t.length ? t : null;
}

function setCachedExternalTitles(id, titles) {
  clearExternalChannelCache(id);
  EXT_CHANNEL_TITLES_CACHE.set(id, titles);
  EXT_CHANNEL_TITLES_CACHE.set(`ext-${id}`, titles);
}

async function readLocalFiles(id) {
  const [f1, f2, lib] = await Promise.all([
    kv.get(`ext_files_${id}`).catch(() => null),
    kv.get(`ext_files_ext-${id}`).catch(() => null),
    kv.get(LIB_KEY).catch(() => null),
  ]);
  let files = (Array.isArray(f1) && f1.length) ? f1 : ((Array.isArray(f2) && f2.length) ? f2 : null);
  if (!files) files = lib?.cache?.[id] || lib?.cache?.[`ext-${id}`] || null;
  return { files: Array.isArray(files) ? files : [], metadataMap: lib?.metadataMap || {} };
}

/**
 * Títulos de un canal externo.
 * @param {object} ch registro del canal (external_sources_v1)
 * @param {{sync?:object, rebuild?:boolean}} opts rebuild = ignorar la memoria y reconstruir
 */
export function loadExternalChannelTitles(ch, { sync = null, rebuild = false } = {}) {
  const id = externalChannelId(ch);
  if (!id) return Promise.resolve([]);
  if (!rebuild) {
    const cached = getCachedExternalTitles(id);
    if (cached) {
      // Ya abierto en esta sesión: se comprueba en segundo plano si otro equipo guardó una copia más nueva
      checkRemoteInBackground(ch, id);
      return Promise.resolve(cached);
    }
  }
  if (loading.has(id)) return loading.get(id);
  const task = (async () => {
    await Promise.all([
      loadOverrides(sync).catch(() => {}),
      loadSeriesMovesAsync().catch(() => {}),
    ]);
    let { files, metadataMap } = await readLocalFiles(id);
    if (files.length && !rebuild) {
      // Canal ya presente en este equipo: leer su extidx_ si hay uno con número de mensaje más reciente.
      // Se espera como mucho 3,5 s; si tarda más, sigue en segundo plano y se aplica al volver a abrirlo.
      const check = refreshExternalFromRemote(ch);
      const updated = await Promise.race([check, new Promise(r => setTimeout(() => r('timeout'), 3500))]);
      if (updated === true) ({ files, metadataMap } = await readLocalFiles(id));
      else if (updated === 'timeout') check.then(ok => { if (ok) onRemoteUpdated(id); }).catch(() => {});
    }
    if (!files.length) {
      // Sin datos en este equipo: usar la copia guardada en la videoteca, si la hay
      const snap = await findExternalSnapshot(id);
      if (snap) {
        await adoptExternalSnapshot(ch, snap);
        ({ files, metadataMap } = await readLocalFiles(id));
      }
    }
    if (!files.length) return [];
    const clean = normalizeExternalFiles(ch, id, files);
    const titles = buildTitlesForExternalChannel(ch, clean, metadataMap);
    setCachedExternalTitles(id, titles);
    return titles;
  })().finally(() => loading.delete(id));
  loading.set(id, task);
  return task;
}

function onRemoteUpdated(id) {
  clearExternalChannelCache(id); // la próxima apertura reconstruye con lo fusionado
  try { window.dispatchEvent(new CustomEvent('tgvideo:ext-remote-updated', { detail: { channelId: id } })); } catch (_) {}
}

function checkRemoteInBackground(ch, id) {
  if (loading.has(id)) return;
  refreshExternalFromRemote(ch).then(ok => { if (ok) onRemoteUpdated(id); }).catch(() => {});
}

/**
 * Actualiza el canal (rápida o completa) y reconstruye sus títulos. Solo LEE del canal externo.
 */
export async function refreshExternalChannel(ch, { tg, sync, isFull = false, scan }) {
  const id = externalChannelId(ch);
  if (typeof scan === 'function') await scan({ tg, sync, channelRecord: ch, isFull, kv });
  clearExternalChannelCache(id);
  const titles = await loadExternalChannelTitles(ch, { sync, rebuild: true });
  schedulePublishExternal(id, 8000);
  return titles;
}

/** Vacía la memoria de un canal y vuelve a construir sus títulos desde lo guardado. */
export async function rebuildExternalChannel(ch, { sync } = {}) {
  clearExternalChannelCache(externalChannelId(ch));
  return loadExternalChannelTitles(ch, { sync, rebuild: true });
}
