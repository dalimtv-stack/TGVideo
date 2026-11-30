// src/upload/multiPartUpload.js
// Módulo para dividir archivos de gran tamaño (30 GB+) en partes y subirlos a Telegram
// generando un manifiesto maestro JSON transparente para los reproductores y la biblioteca.
import { Api } from 'telegram';
import { getTelegramAccountType, getTelegramMaxFileSize } from '../settings/device.js';
import { ensureConnected } from '../core/telegram.js';

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

export function isMultiPartFile(file, accountType = null) {
  if (!file || !file.size) return false;
  const maxBytes = getTelegramMaxFileSize(accountType);
  return file.size > maxBytes;
}

export function getMultiPartChunkSize(accountType = null) {
  return getTelegramMaxFileSize(accountType);
}

export async function uploadMultiPartFile({
  client,
  peer,
  file,
  finalFilename,
  caption,
  videoDuration = 0,
  taskId,
  setTaskStatus,
  isCancelled,
  isPaused,
  waitIfPaused,
  isRestartRequested,
  uploadFileChunkedFn,
  sendFileSafeFn,
  accountType = null,
}) {
  const checkAbort = () => {
    if (typeof isCancelled === 'function' && isCancelled()) throw new Error('Subida cancelada por el usuario');
    if (typeof isRestartRequested === 'function' && isRestartRequested()) throw new Error('RESTART_REQUESTED');
  };

  checkAbort();
  await ensureConnected(client);
  checkAbort();

  const chunkSize = getMultiPartChunkSize(accountType);
  const partCount = Math.ceil(file.size / chunkSize);
  const partEntries = [];

  setTaskStatus(`Iniciando subida fragmentada de ${formatBytes(file.size)} en ${partCount} partes…`, 1);

  for (let i = 0; i < partCount; i++) {
    checkAbort();
    if (typeof waitIfPaused === 'function') await waitIfPaused();
    checkAbort();

    const partNum = i + 1;
    const startByte = i * chunkSize;
    const endByte = Math.min(file.size, (i + 1) * chunkSize);
    const partSize = endByte - startByte;

    // Slicing instantáneo nativo sin cargar el archivo completo en memoria RAM
    const partBlob = file.slice(startByte, endByte);
    const partFilename = `${finalFilename}.parte${String(partNum).padStart(4, '0')}`;

    const baseProgressRatio = startByte / file.size;
    const currentBasePct = Math.round(baseProgressRatio * 100);
    setTaskStatus(`Subiendo parte ${partNum}/${partCount} (${currentBasePct}%)…`, currentBasePct);

    // Subir los trozos de esta parte
    const inputFile = await uploadFileChunkedFn(client, {
      file: partBlob,
      name: partFilename,
      isCancelled,
      isPaused,
      waitIfPaused,
      isRestartRequested,
      onProgress: (partProgress, speedStr, etaStr) => {
        checkAbort();
        const uploadedInPart = Math.round(partProgress * partSize);
        const totalUploadedBytes = startByte + uploadedInPart;
        const totalRatio = totalUploadedBytes / file.size;
        const totalPct = Math.min(99, Math.round(totalRatio * 100));
        const speedText = speedStr ? ` · ${speedStr}` : '';
        const etaText = etaStr ? ` · Restante: ${etaStr}` : '';
        setTaskStatus(
          `Subiendo parte ${partNum}/${partCount} (${formatBytes(totalUploadedBytes)} / ${formatBytes(file.size)} - ${totalPct}%)${speedText}${etaText}`,
          totalPct
        );
      },
    });

    checkAbort();
    await ensureConnected(client);
    checkAbort();

    setTaskStatus(`Registrando parte ${partNum}/${partCount} en Telegram…`, Math.round(((i + 0.95) / partCount) * 100));

    const filenameAttr = new Api.DocumentAttributeFilename({ fileName: partFilename });
    const partMsg = await sendFileSafeFn(client, peer, {
      file: inputFile,
      caption: `[Parte ${partNum}/${partCount}] ${finalFilename}`,
      forceDocument: true,
      attributes: [filenameAttr],
    });

    if (!partMsg || !partMsg.id) {
      throw new Error(`Error al registrar el mensaje de la parte ${partNum} en Telegram.`);
    }

    partEntries.push({
      part: partNum,
      messageId: partMsg.id,
      size: partSize,
      fileName: partFilename,
    });
  }

  // Subir el archivo maestro de manifiesto JSON
  checkAbort();
  setTaskStatus('Registrando archivo maestro y metadatos en Telegram…', 99);

  const manifest = {
    tgvideo: 'multipart',
    version: 1,
    fileName: finalFilename,
    totalSize: file.size,
    duration: videoDuration || 0,
    mimeType: file.type || (finalFilename.endsWith('.mp4') ? 'video/mp4' : 'video/x-matroska'),
    parts: partEntries,
  };

  const manifestStr = JSON.stringify(manifest, null, 2);
  const manifestBlob = new Blob([manifestStr], { type: 'application/json' });
  const manifestFilename = `${finalFilename}.tgv.json`;

  const jsonInputFile = await uploadFileChunkedFn(client, {
    file: manifestBlob,
    name: manifestFilename,
    isCancelled,
    isPaused,
    waitIfPaused,
    isRestartRequested,
  });

  checkAbort();
  await ensureConnected(client);
  checkAbort();

  const partIdsList = partEntries.map(p => p.messageId).join(',');
  const partsLine = `Partes: ${partIdsList}`;
  const sizeLine = `Tamaño: ${file.size}`;
  const durationLine = videoDuration > 0 ? `Duración: ${videoDuration}` : '';

  // Integrar metadatos multipart en el caption estándar
  let fullCaption = caption ? `${caption.trim()}\n${partsLine}\n${sizeLine}` : `${partsLine}\n${sizeLine}`;
  if (durationLine) fullCaption += `\n${durationLine}`;

  const manifestAttr = new Api.DocumentAttributeFilename({ fileName: manifestFilename });
  const masterMsg = await sendFileSafeFn(client, peer, {
    file: jsonInputFile,
    caption: fullCaption.slice(0, 1024),
    forceDocument: true,
    attributes: [manifestAttr],
  });

  setTaskStatus('Subida completada con éxito.', 100);
  return masterMsg;
}
