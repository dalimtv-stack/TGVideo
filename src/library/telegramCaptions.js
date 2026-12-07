// src/library/telegramCaptions.js
// Gestor unificado para la edición de captions en Telegram con control de FloodWait,
// registro en la barra de tareas global y omisión inteligente de peticiones duplicadas.

import { Api } from 'telegram';
import { parseCaption } from './parse.js';
import {
  startUploadTask,
  updateUploadTask,
  finishUploadTask,
  failUploadTask,
  isTaskCancelled,
} from '../ui/uploadTasks.js';
import { noteCaptionEdit } from '../sync/libraryIndex.js';

export function getFloodWaitSeconds(err) {
  if (typeof err?.seconds === 'number' && err.seconds > 0) {
    return err.seconds;
  }
  const str = String(err?.errorMessage || err?.message || err || '');
  const match = str.match(/FLOOD_WAIT_(\d+)/i) || str.match(/wait of (\d+)\s*seconds/i);
  if (match) {
    const s = parseInt(match[1], 10);
    if (!isNaN(s) && s > 0) return s;
  }
  return 0;
}

export function describeTelegramError(error) {
  const message = String(error?.errorMessage || error?.message || error || 'Error desconocido').trim();
  const code = error?.code || error?.errorCode;
  return code && !message.includes(String(code)) ? `${code}: ${message}` : message;
}

export async function resolvePeer(client, tg, target) {
  if (!target) throw new Error('Canal no especificado para resolver peer');
  if (target.className?.startsWith('InputPeer') || target._ === 'inputPeerChannel' || target._ === 'inputPeerChat') {
    return target;
  }
  if (target.entity) return target.entity;
  if (tg?.peerOf && typeof target === 'object' && (target.accessHash || target.hash)) {
    try {
      const p = tg.peerOf(target);
      if (p) return p;
    } catch (_) {}
  }
  const rawId = String(typeof target === 'object' ? (target.tgChannelId || target.channelId || target.id || '') : target).split('_top_')[0].trim();
  if (!rawId) throw new Error('ID de canal no válido');

  if (client?.getInputEntity) {
    try {
      return await client.getInputEntity(rawId);
    } catch (_) {
      try {
        const clean = rawId.replace(/^-100/, '').replace(/^-/, '');
        return await client.getInputEntity(`-100${clean}`);
      } catch (err) {
        if (tg?.peerOf) {
          const clean = rawId.replace(/^-100/, '').replace(/^-/, '');
          return tg.peerOf({ id: clean, accessHash: typeof target === 'object' ? (target.accessHash || target.hash) : '0' });
        }
        throw new Error(`No se pudo resolver el canal en Telegram: ${err.message || String(err)}`);
      }
    }
  }
  if (tg?.peerOf) {
    return tg.peerOf(target);
  }
  throw new Error('No se pudo resolver el peer del canal en Telegram');
}

/**
 * Ejecuta la edición masiva o individual de captions en Telegram con:
 * - Omisión de llamadas innecesarias si el caption no cambia.
 * - Control adaptativo de pausas para evitar rate limits.
 * - Espera y reintento inteligente de FLOOD_WAIT_X con cuenta regresiva.
 * - Registro en la barra global de tareas (uploadTasks).
 * - Actualización inmediata del objeto archivo en memoria.
 */
export async function bulkEditMessageCaptions({
  client,
  tg,
  title,
  items, // array de { file, finalCaption }
  taskTitle = 'Editando captions en Telegram',
  statusEl = null,
  delayMs = 1800,
  onProgress = null,
}) {
  if (!client || !items || !items.length) return { successCount: 0, failedCount: 0, skippedCount: 0 };

  const validItems = items.filter(it => it.file && it.file.messageId);
  if (!validItems.length) return { successCount: 0, failedCount: 0, skippedCount: 0 };

  let successCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let lastError = null;
  const failedDetails = [];

  const taskId = validItems.length > 1
    ? startUploadTask(`📝 ${taskTitle} (${validItems.length})`, 'Preparando mensajes…', 0)
    : null;

  try {
    for (let i = 0; i < validItems.length; i++) {
      if (taskId && isTaskCancelled(taskId)) break;

      const { file, finalCaption } = validItems[i];
      const currentCap = String(file.rawCaption || file.caption || '').trim();
      const desiredCap = String(finalCaption || '').trim();

      // Si el caption deseado ya coincide exactamente con el actual, omitir llamada a Telegram
      if (currentCap && currentCap === desiredCap) {
        skippedCount++;
        successCount++;
        continue;
      }

      if (statusEl) {
        statusEl.style.color = '#38bdf8';
        statusEl.textContent = `Actualizando mensaje ${i + 1}/${validItems.length} en Telegram…`;
      }
      if (taskId) {
        updateUploadTask(taskId, {
          status: `Actualizando archivo ${i + 1}/${validItems.length}…`,
          percent: Math.round((i / validItems.length) * 100),
        });
      }

      const peer = await resolvePeer(client, tg, file.channel || file.channelId || title?.channel || title?.origen?.channelId);

      let saved = false;
      let retries = 0;
      const maxRetries = 3;

      while (!saved && retries <= maxRetries && !(taskId && isTaskCancelled(taskId))) {
        try {
          await client.invoke(new Api.messages.EditMessage({
            peer,
            id: Number(file.messageId),
            message: desiredCap,
          }));

          file.caption = desiredCap;
          file.rawCaption = desiredCap;
          noteCaptionEdit(file.channelId || file.channel?.id || title?.channel?.id, file.messageId, desiredCap);
          const parsed = parseCaption(desiredCap);
          if (parsed.fileName) file.captionFileName = parsed.fileName;
          if (parsed.section) file.section = parsed.section;
          if (parsed.tmdbId) file.tmdbId = parsed.tmdbId;
          if (parsed.imdbId) file.imdbId = parsed.imdbId;
          if (parsed.synopsis) {
            file.synopsis = parsed.synopsis;
            file.metadata = { ...(file.metadata || {}), overview: parsed.synopsis };
          } else {
            file.synopsis = null;
            if (file.metadata?.overview) {
              const { overview, ...rest } = file.metadata;
              file.metadata = rest;
            }
          }
          if (parsed.episodeTitle) {
            file.episodeTitle = parsed.episodeTitle;
            file.metadata = { ...(file.metadata || {}), name: parsed.episodeTitle };
          } else {
            file.episodeTitle = null;
          }
          if (parsed.season !== undefined) file.season = parsed.season;
          if (parsed.episode !== undefined) file.episode = parsed.episode;

          successCount++;
          saved = true;
          onProgress?.(i + 1, validItems.length, file);
        } catch (mErr) {
          const em = String(mErr?.errorMessage || mErr?.message || mErr || '');
          if (/MESSAGE_NOT_MODIFIED/i.test(em)) {
            successCount++;
            saved = true;
            break;
          }

          const waitSec = getFloodWaitSeconds(mErr);
          if (waitSec > 0) {
            retries++;
            let remaining = waitSec + 1;
            while (remaining > 0 && !(taskId && isTaskCancelled(taskId))) {
              const floodMsg = `⏳ Telegram FloodWait: esperando ${remaining}s antes de reanudar (${successCount}/${validItems.length})…`;
              if (statusEl) {
                statusEl.style.color = '#f59e0b';
                statusEl.textContent = floodMsg;
              }
              if (taskId) {
                updateUploadTask(taskId, {
                  title: `⏳ Esperando a Telegram (${waitSec}s)`,
                  status: floodMsg,
                  percent: Math.round((i / validItems.length) * 100),
                });
              }
              await new Promise(r => setTimeout(r, 1000));
              remaining--;
            }
            if (taskId && isTaskCancelled(taskId)) break;
            continue;
          }

          console.warn('[telegramCaptions] Error editando mensaje en Telegram:', file.messageId, mErr);
          failedCount++;
          lastError = mErr;
          const failedChannel = file.channel || file.channelId || title?.channel;
          failedDetails.push({
            index: i + 1,
            name: file.captionFileName || file.fileName || file.label || `Archivo ${i + 1}`,
            channel: failedChannel?.title || failedChannel?.name || failedChannel?.id || 'Canal desconocido',
            messageId: file.messageId,
            reason: describeTelegramError(mErr),
          });
          break;
        }
      }

      if (taskId && isTaskCancelled(taskId)) break;

      // Pausa adaptativa preventiva entre peticiones para no saturar Telegram
      if (validItems.length > 1 && !(taskId && isTaskCancelled(taskId))) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }

    if (taskId) {
      if (isTaskCancelled(taskId)) {
        // tarea ya marcada como cancelada
      } else if (failedCount > 0) {
        failUploadTask(taskId, `Completado con incidencias: ${successCount} guardados, ${failedCount} fallidos`);
      } else {
        finishUploadTask(taskId, `✓ ${successCount} captions actualizados correctamente`);
      }
    }
  } catch (err) {
    console.warn('[telegramCaptions] Error general en bulkEditMessageCaptions:', err);
    if (taskId) failUploadTask(taskId, `Error: ${describeTelegramError(err)}`);
  }

  return { successCount, failedCount, skippedCount, lastError, failedDetails };
}
