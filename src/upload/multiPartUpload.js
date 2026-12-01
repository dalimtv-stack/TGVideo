// src/upload/multiPartUpload.js
// Módulo para dividir archivos de gran tamaño (30 GB+) en partes y subirlos a Telegram
// generando un manifiesto maestro JSON transparente para los reproductores y la biblioteca.
// Incluye detección y verificación automática de partes previamente subidas para reanudar
// transferencias interrumpidas asegurando el punto exacto de corte de cada parte.
import { Api } from 'telegram';
import { getTelegramAccountType, getTelegramMaxFileSize } from '../settings/device.js';
import { ensureConnected } from '../core/telegram.js';
import { cleanMultiPartBaseName } from '../library/parse.js';

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function isMultiPartFile(file, accountType = null) {
  if (!file || !file.size) return false;
  const maxBytes = getTelegramMaxFileSize(accountType);
  return file.size > maxBytes;
}

export function getMultiPartChunkSize(accountType = null) {
  return getTelegramMaxFileSize(accountType);
}

function getMultiPartStorageKey(finalFilename, fileSize) {
  const baseName = cleanMultiPartBaseName(finalFilename || '');
  return `tgv_multipart_${baseName}_${fileSize}`;
}

export function saveMultiPartProgress({
  finalFilename,
  fileSize,
  peerId,
  chunkSize,
  parts,
}) {
  try {
    if (typeof localStorage === 'undefined') return;
    const key = getMultiPartStorageKey(finalFilename, fileSize);
    const data = {
      finalFilename: cleanMultiPartBaseName(finalFilename),
      fileSize,
      peerId: String(peerId || ''),
      chunkSize,
      parts: (parts || []).map(p => ({
        part: p.part,
        messageId: p.messageId,
        size: p.size,
        fileName: p.fileName,
      })),
      updatedAt: Date.now(),
    };
    localStorage.setItem(key, JSON.stringify(data));
  } catch (err) {
    console.warn('[multiPartUpload] Error guardando progreso en localStorage:', err);
  }
}

export function getStoredMultiPartProgress({ finalFilename, fileSize }) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const key = getMultiPartStorageKey(finalFilename, fileSize);
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

export function clearMultiPartProgress({ finalFilename, fileSize }) {
  try {
    if (typeof localStorage === 'undefined') return;
    const key = getMultiPartStorageKey(finalFilename, fileSize);
    localStorage.removeItem(key);
  } catch (_) {}
}

/**
 * Escanea el canal de Telegram y la caché local persistente para detectar y verificar
 * qué partes del archivo ya han sido subidas, comprobando el corte exacto de bytes.
 */
export async function findExistingMultiPartUpload({
  client,
  peer,
  finalFilename,
  fileSize,
  accountType = null,
}) {
  const baseName = cleanMultiPartBaseName(finalFilename || '');
  const defaultChunkSize = getMultiPartChunkSize(accountType);
  const channelPartsMap = new Map();

  // 1. Escanear mensajes recientes del canal de destino en Telegram
  if (client && peer) {
    try {
      await ensureConnected(client);
      for await (const msg of client.iterMessages(peer, { limit: 250, waitTime: 0.1 })) {
        const doc = msg?.document || msg?.media?.document;
        if (!doc) continue;
        const docSize = Number(doc.size || 0);
        if (docSize <= 0) continue;

        const fileNameAttr = doc.attributes?.find(a => a.className === 'DocumentAttributeFilename')?.fileName || '';
        const caption = msg.message || '';

        let partNum = null;

        // Comprobar coincidencia por nombre de archivo: *.parte0001, *.part1, etc.
        const fileMatch = fileNameAttr.match(/^(.*)\.(?:parte|part)(\d+)$/i);
        if (fileMatch) {
          const matchBase = cleanMultiPartBaseName(fileMatch[1]);
          if (matchBase.toLowerCase() === baseName.toLowerCase()) {
            partNum = parseInt(fileMatch[2], 10);
          }
        }

        // Comprobar coincidencia alternativa en el pie de mensaje: [Parte X/Y] Nombre
        if (!partNum && caption) {
          const capMatch = caption.match(/^\[Parte\s+(\d+)(?:\s*\/\s*(\d+))?\]\s*(.*)$/im);
          if (capMatch) {
            const capTitle = cleanMultiPartBaseName(capMatch[3].trim());
            if (
              capTitle.toLowerCase().includes(baseName.toLowerCase()) ||
              baseName.toLowerCase().includes(capTitle.toLowerCase())
            ) {
              partNum = parseInt(capMatch[1], 10);
            }
          }
        }

        if (partNum && Number.isInteger(partNum) && partNum > 0) {
          const existing = channelPartsMap.get(partNum);
          if (!existing || (msg.date && msg.date > (existing.date || 0))) {
            channelPartsMap.set(partNum, {
              part: partNum,
              messageId: msg.id,
              size: docSize,
              fileName: fileNameAttr || `${baseName}.parte${String(partNum).padStart(4, '0')}`,
              date: msg.date || 0,
            });
          }
        }
      }
    } catch (scanErr) {
      console.warn('[multiPartUpload] Error escaneando canal en Telegram:', scanErr?.message || scanErr);
    }
  }

  // 2. Si hay partes en localStorage no encontradas en los últimos mensajes, verificarlas por ID
  const stored = getStoredMultiPartProgress({ finalFilename, fileSize });
  if (stored && Array.isArray(stored.parts) && client && peer) {
    const missingStored = stored.parts.filter(p => !channelPartsMap.has(p.part) && p.messageId);
    if (missingStored.length > 0) {
      try {
        const ids = missingStored.map(p => p.messageId);
        const msgs = await client.getMessages(peer, { ids });
        for (const msg of (msgs || [])) {
          if (!msg) continue;
          const doc = msg.document || msg.media?.document;
          if (!doc) continue;
          const matchingStored = missingStored.find(p => p.messageId === msg.id);
          if (matchingStored) {
            channelPartsMap.set(matchingStored.part, {
              part: matchingStored.part,
              messageId: msg.id,
              size: Number(doc.size || matchingStored.size),
              fileName: matchingStored.fileName,
              date: msg.date || 0,
            });
          }
        }
      } catch (verifyErr) {
        console.warn('[multiPartUpload] Error verificando IDs de partes en caché:', verifyErr);
      }
    }
  }

  // 3. Verificar la continuidad exacta y el punto de corte seguro
  const part1 = channelPartsMap.get(1);
  if (!part1 || part1.size <= 0) {
    return {
      resumable: false,
      verifiedParts: [],
      nextPartNumber: 1,
      startByte: 0,
      partCount: Math.ceil(fileSize / defaultChunkSize),
      chunkSize: defaultChunkSize,
      verifiedBytes: 0,
      cutOffDetail: 'No se encontraron partes previas en Telegram. Se iniciará desde la Parte 1.',
      isComplete: false,
    };
  }

  // El tamaño de la Parte 1 determina de forma indiscutible el tamaño de corte utilizado
  const detectedChunkSize = part1.size;
  const partCount = Math.ceil(fileSize / detectedChunkSize);

  let accumulatedBytes = 0;
  const verifiedParts = [];
  let cutOffDetail = '';

  for (let p = 1; p <= partCount; p++) {
    const partData = channelPartsMap.get(p);
    if (!partData) {
      const prev = p - 1;
      cutOffDetail = `La parte ${prev} finalizó íntegra en el byte ${accumulatedBytes} (${formatBytes(accumulatedBytes)}). La parte ${p} no está en Telegram. Se reanudará desde la parte ${p}.`;
      break;
    }

    const expectedStartByte = accumulatedBytes;
    const expectedEndByte = Math.min(fileSize, accumulatedBytes + detectedChunkSize);
    const expectedPartSize = expectedEndByte - expectedStartByte;

    // Asegurarse de que esta parte no se ha cortado de forma incompleta
    if (partData.size !== expectedPartSize) {
      cutOffDetail = `La parte ${p} en Telegram está incompleta (${formatBytes(partData.size)} de ${formatBytes(expectedPartSize)}). El corte íntegro comprobado llega hasta la parte ${p - 1} (byte ${accumulatedBytes} / ${formatBytes(accumulatedBytes)}). Se reanudará desde la parte ${p}.`;
      console.warn(`[multiPartUpload] ${cutOffDetail}`);
      break;
    }

    verifiedParts.push({
      part: p,
      messageId: partData.messageId,
      size: partData.size,
      fileName: partData.fileName,
      startByte: expectedStartByte,
      endByte: expectedEndByte,
    });

    accumulatedBytes += partData.size;
  }

  const nextPartNumber = verifiedParts.length + 1;
  const resumable = verifiedParts.length > 0;

  if (verifiedParts.length === partCount) {
    cutOffDetail = `Todas las ${partCount} partes ya están subidas y verificadas en Telegram (${formatBytes(accumulatedBytes)}). Solo falta registrar el archivo maestro.`;
  } else if (!cutOffDetail && verifiedParts.length > 0) {
    cutOffDetail = `Partes 1 a ${verifiedParts.length} verificadas (hasta byte ${accumulatedBytes} / ${formatBytes(accumulatedBytes)}). Se reanudará en la parte ${nextPartNumber}.`;
  }

  return {
    resumable,
    verifiedParts,
    nextPartNumber,
    startByte: accumulatedBytes,
    partCount,
    chunkSize: detectedChunkSize,
    verifiedBytes: accumulatedBytes,
    cutOffDetail,
    isComplete: verifiedParts.length === partCount,
  };
}

/**
 * Renderiza dinámicamente un banner informativo en el formulario de subida
 * indicando al usuario si se han detectado partes previas verificadas.
 */
export async function renderMultiPartResumeBadge({
  container,
  client,
  peer,
  finalFilename,
  fileSize,
  accountType = null,
  onResetResume = null,
}) {
  if (!container) return null;
  container.style.display = 'block';
  container.innerHTML = `
    <div style="background:rgba(56,189,248,0.08);border:1px solid rgba(56,189,248,0.25);border-radius:6px;padding:0.6rem 0.9rem;color:#7dd3fc;font-size:0.83rem;display:flex;align-items:center;gap:0.5rem;">
      <span class="admin-upload-spinner" style="display:inline-block;width:12px;height:12px;border:2px solid #38bdf8;border-top-color:transparent;border-radius:50%;animation:spin 0.8s linear infinite;"></span>
      <span>Comprobando partes previas en Telegram…</span>
    </div>
  `;

  try {
    const info = await findExistingMultiPartUpload({
      client,
      peer,
      finalFilename,
      fileSize,
      accountType,
    });

    if (info && info.resumable && info.verifiedParts?.length > 0) {
      const pct = Math.round((info.verifiedBytes / fileSize) * 100);
      container.innerHTML = `
        <div style="background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.35);border-radius:6px;padding:0.75rem 1rem;color:#6ee7b7;font-size:0.85rem;">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.4rem;">
            <div style="font-weight:700;display:flex;align-items:center;gap:0.45rem;color:#34d399;">
              <span>⚡ Subida previa detectada y verificada</span>
            </div>
            <span style="font-size:0.78rem;background:rgba(16,185,129,0.2);padding:2px 8px;border-radius:9999px;font-weight:600;color:#a7f3d0;">
              ${pct}% avanzado
            </span>
          </div>
          <div style="margin-top:0.35rem;color:#ecfdf5;font-size:0.83rem;line-height:1.4;">
            Se han verificado <strong>${info.verifiedParts.length} de ${info.partCount} partes</strong> en Telegram (${formatBytes(info.verifiedBytes)} listos).
            ${info.isComplete ? 'Todas las partes están listas. Solo se generará el manifiesto.' : `Al iniciar, la subida continuará automáticamente desde la <strong>Parte ${info.nextPartNumber}</strong>.`}
          </div>
          <div style="margin-top:0.3rem;color:#93c5fd;font-size:0.8rem;">
            ℹ️ ${esc(info.cutOffDetail)}
          </div>
        </div>
      `;
      return info;
    } else {
      container.style.display = 'none';
      container.innerHTML = '';
      return null;
    }
  } catch (err) {
    container.style.display = 'none';
    container.innerHTML = '';
    return null;
  }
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
  skipResume = false,
}) {
  const checkAbort = () => {
    if (typeof isCancelled === 'function' && isCancelled()) throw new Error('Subida cancelada por el usuario');
    if (typeof isRestartRequested === 'function' && isRestartRequested()) throw new Error('RESTART_REQUESTED');
  };

  checkAbort();
  await ensureConnected(client);
  checkAbort();

  const defaultChunkSize = getMultiPartChunkSize(accountType);
  let chunkSize = defaultChunkSize;
  let partCount = Math.ceil(file.size / chunkSize);
  const partEntries = [];
  let startIndex = 0;

  // Detección y verificación de partes previamente subidas
  if (!skipResume) {
    try {
      setTaskStatus('Verificando partes previamente subidas en Telegram…', 0);
      const resumeInfo = await findExistingMultiPartUpload({
        client,
        peer,
        finalFilename,
        fileSize: file.size,
        accountType,
      });

      if (resumeInfo && resumeInfo.resumable && resumeInfo.verifiedParts?.length > 0) {
        chunkSize = resumeInfo.chunkSize || defaultChunkSize;
        partCount = resumeInfo.partCount || Math.ceil(file.size / chunkSize);

        for (const vp of resumeInfo.verifiedParts) {
          partEntries.push({
            part: vp.part,
            messageId: vp.messageId,
            size: vp.size,
            fileName: vp.fileName,
          });
        }

        startIndex = resumeInfo.nextPartNumber - 1;
        const verifiedPct = Math.round((resumeInfo.verifiedBytes / file.size) * 100);
        console.info(`[multiPartUpload] Reanudación activa: ${resumeInfo.cutOffDetail}`);

        if (startIndex < partCount) {
          setTaskStatus(
            `Reanudando subida en parte ${resumeInfo.nextPartNumber}/${partCount} (${formatBytes(resumeInfo.verifiedBytes)} ya verificados en Telegram)…`,
            verifiedPct
          );
        } else {
          setTaskStatus(
            `Todas las partes (${partCount}/${partCount}) están verificadas en Telegram. Generando archivo maestro…`,
            98
          );
        }
      }
    } catch (errResume) {
      console.warn('[multiPartUpload] Error comprobando reanudación previa, continuando desde inicio:', errResume);
    }
  }

  if (startIndex === 0) {
    setTaskStatus(`Iniciando subida fragmentada de ${formatBytes(file.size)} en ${partCount} partes…`, 1);
  }

  for (let i = startIndex; i < partCount; i++) {
    checkAbort();
    if (typeof waitIfPaused === 'function') await waitIfPaused();
    checkAbort();

    const partNum = i + 1;
    const startByte = i * chunkSize;
    const endByte = Math.min(file.size, (i + 1) * chunkSize);
    const partSize = endByte - startByte;

    // Slicing instantáneo nativo sin cargar el archivo completo en memoria RAM
    const partBlob = file.slice(startByte, endByte);
    const partFilename = `${cleanMultiPartBaseName(finalFilename)}.parte${String(partNum).padStart(4, '0')}`;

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
      caption: `[Parte ${partNum}/${partCount}] ${cleanMultiPartBaseName(finalFilename)}`,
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

    // Guardar progreso persistentemente tras cada parte completada con éxito
    saveMultiPartProgress({
      finalFilename,
      fileSize: file.size,
      peerId: peer?.channelId || peer?.id || peer,
      chunkSize,
      parts: partEntries,
    });
  }

  // Subir el archivo maestro de manifiesto JSON
  checkAbort();
  setTaskStatus('Registrando archivo maestro y metadatos en Telegram…', 99);

  const manifest = {
    tgvideo: 'multipart',
    version: 1,
    fileName: cleanMultiPartBaseName(finalFilename),
    totalSize: file.size,
    duration: videoDuration || 0,
    mimeType: file.type || (finalFilename.endsWith('.mp4') ? 'video/mp4' : 'video/x-matroska'),
    parts: partEntries,
  };

  const manifestStr = JSON.stringify(manifest, null, 2);
  const manifestBlob = new Blob([manifestStr], { type: 'application/json' });
  const manifestFilename = `${cleanMultiPartBaseName(finalFilename)}.tgv.json`;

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

  // Limpiar progreso en almacenamiento local al terminar con éxito
  clearMultiPartProgress({ finalFilename, fileSize: file.size });

  setTaskStatus('Subida completada con éxito.', 100);
  return masterMsg;
}
