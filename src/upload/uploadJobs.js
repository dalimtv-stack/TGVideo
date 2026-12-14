// src/upload/uploadJobs.js
// Subidas desde Jellyfin / URL que se pueden retomar en CUALQUIER equipo de la misma cuenta.
//
// Cada subida remota deja una ficha en el canal de sincronización (Perfiles::TGVideo::tgstorage) como
// mensaje de texto «#TGVideoSubida {json}». La ficha lleva todo lo necesario para seguir sin volver a
// pegar el enlace: origen (Jellyfin: servidor, elemento y clave API; URL: el enlace), nombre final,
// caption, canal de destino y por qué bloque de 512 KB iba el archivo que se estaba enviando.
//  - Se edita el mismo mensaje (sin subir archivos ni crear mensajes nuevos) como mucho cada 45 s.
//  - Al terminar o cancelar, la ficha se borra. Si la subida falla o la app se cierra, se queda y
//    aparece en «Subidas interrumpidas» (Administración › Subir archivos) de todos los equipos.
//  - Si otro equipo la está subiendo (dio señales hace menos de 3 min) se avisa antes de retomarla.
// Ojo: la ficha incluye la clave API de Jellyfin; la ve cualquiera con acceso al canal de sincronización.
import bigInt from 'big-integer';

export const JOB_TAG = '#TGVideoSubida';
const SAVE_EVERY_MS = 45000;
export const STALE_MS = 3 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LOCAL_IDS_KEY = 'tgv_upload_job_ids_v1';

/** Fichas que se están subiendo ahora mismo en ESTE equipo (id → tracker). */
const activeHere = new Map();

export function isJobActiveHere(id) { return activeHere.has(id); }

export function deviceId() {
  try {
    let id = localStorage.getItem('tgvideo_device_id');
    if (!id) {
      id = 'dev_' + Math.random().toString(36).slice(2, 9) + '_' + Date.now().toString(36);
      localStorage.setItem('tgvideo_device_id', id);
    }
    return id;
  } catch (_) { return 'device_default'; }
}

export function deviceLabel() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const apk = typeof window !== 'undefined' && !!window.Capacitor?.isNativePlatform?.();
  if (/AFT|Fire TV/i.test(ua)) return 'Fire TV';
  if (apk) return /TV|AFT|BRAVIA|SMART/i.test(ua) ? 'Android TV (APK)' : 'Android (APK)';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android (web)';
  if (/Windows/i.test(ua)) return 'PC Windows';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Otro equipo';
}

function readLocalIds() {
  try { const a = JSON.parse(localStorage.getItem(LOCAL_IDS_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}
function writeLocalIds(ids) {
  try { localStorage.setItem(LOCAL_IDS_KEY, JSON.stringify(Array.from(new Set(ids)).slice(-50))); } catch (_) {}
}

async function channel() {
  const tg = typeof window !== 'undefined' ? window.tg : null;
  const sync = typeof window !== 'undefined' ? window.sync : null;
  const client = tg?.getClient?.();
  if (!client || !sync?.findOrCreateSyncChannel || !tg?.peerOf) return null;
  const ch = await sync.findOrCreateSyncChannel();
  if (!ch) return null;
  return { client, peer: tg.peerOf(ch) };
}

const encode = (job) => `${JOB_TAG}\n${JSON.stringify(job)}`;
function decode(text) {
  const s = String(text || '');
  if (!s.startsWith(JOB_TAG)) return null;
  try {
    const j = JSON.parse(s.slice(JOB_TAG.length).trim());
    return j && j.v === 1 && j.id && j.source ? j : null;
  } catch (_) { return null; }
}

/** Fichas pendientes (de todos los equipos), más recientes primero. Borra las de más de 7 días. */
export async function listUploadJobs() {
  const c = await channel();
  if (!c) return [];
  const found = new Map();
  const add = (m) => {
    const job = decode(m?.message);
    if (job && !found.has(m.id)) found.set(m.id, { ...job, messageId: m.id });
  };
  try { (await c.client.getMessages(c.peer, { search: JOB_TAG, limit: 50 })).forEach(add); } catch (err) {
    console.warn('[uploadJobs] Búsqueda de subidas pendientes fallida:', err?.message || err);
  }
  // La búsqueda de Telegram puede tardar en indexar un mensaje recién enviado: los de este equipo, por id
  const localIds = readLocalIds().filter(id => !found.has(id));
  if (localIds.length) {
    try { (await c.client.getMessages(c.peer, { ids: localIds })).forEach(m => m && add(m)); } catch (_) {}
  }
  const now = Date.now();
  const jobs = [];
  const old = [];
  for (const j of found.values()) (now - (j.updatedAt || 0) > MAX_AGE_MS ? old : jobs).push(j);
  if (old.length) c.client.deleteMessages(c.peer, old.map(j => j.messageId), { revoke: true }).catch(() => {});
  writeLocalIds(readLocalIds().filter(id => jobs.some(j => j.messageId === id)));
  return jobs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function deleteUploadJob(job) {
  if (!job?.messageId) return;
  const c = await channel();
  if (c) await c.client.deleteMessages(c.peer, [job.messageId], { revoke: true }).catch(() => {});
  writeLocalIds(readLocalIds().filter(id => id !== job.messageId));
}

/** Errores de Telegram que dicen que ya no guarda los bloques subidos antes (o parte de ellos). */
export function lostPartsInfo(err) {
  const msg = `${err?.errorMessage || ''} ${err?.message || ''}`;
  const m = msg.match(/FILE_PART_(\d+)_MISSING/);
  if (m) return { part: Number(m[1]) };
  if (/FILE_PART_MISSING|FILE_PARTS_INVALID|FILE_PART_INVALID|FILE_PART_SIZE_CHANGED|FILE_ID_INVALID/.test(msg)) return { part: 0 };
  return null;
}

/**
 * Empieza a seguir una subida remota (o retoma una ficha existente con `resumeJob`).
 * Devuelve null para archivos locales: esos no se pueden retomar desde otro equipo.
 */
export function trackUploadJob({ file, resumeJob = null, finalFilename, caption, targetChannelId, targetTitle, videoAsDocument }) {
  const source = resumeJob?.source || file?.resumeSource;
  if (!source || !file?.isRemote) return null;
  const job = resumeJob
    ? { ...resumeJob }
    : {
        v: 1,
        id: `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        source,
        name: file.name,
        size: file.size,
        finalFilename,
        caption,
        target: { id: String(targetChannelId ?? ''), title: targetTitle || '' },
        videoAsDocument: !!videoAsDocument,
        createdAt: Date.now(),
        chunk: null,
        pct: 0,
      };
  const messageId = job.messageId || null;
  delete job.messageId;
  let msgId = messageId;
  let lastSaved = 0;
  let saving = null;
  let dirty = true;
  let closed = false;
  let lostPartsRetries = 0;

  const stamp = (status, error = '') => {
    job.status = status;
    job.error = error || '';
    job.device = deviceId();
    job.deviceName = deviceLabel();
    job.updatedAt = Date.now();
  };

  async function save(force = false) {
    if (closed && !force) return;
    if (saving) { dirty = true; return saving; }
    saving = (async () => {
      try {
        const c = await channel();
        if (!c) return;
        dirty = false;
        lastSaved = Date.now();
        const text = encode(job);
        if (msgId) {
          try {
            await c.client.editMessage(c.peer, { message: msgId, text, parseMode: false });
            return;
          } catch (err) {
            if (/MESSAGE_NOT_MODIFIED/.test(err?.errorMessage || err?.message || '')) return;
            if (!/MESSAGE_ID_INVALID|MESSAGE_EDIT_TIME_EXPIRED|MESSAGE_AUTHOR_REQUIRED/.test(err?.errorMessage || err?.message || '')) throw err;
            msgId = null; // la ficha se borró o ya no se puede editar: se crea otra
          }
        }
        const sent = await c.client.sendMessage(c.peer, { message: text, parseMode: false });
        if (sent?.id) {
          const prev = msgId;
          msgId = sent.id;
          writeLocalIds([...readLocalIds(), sent.id]);
          if (prev) c.client.deleteMessages(c.peer, [prev], { revoke: true }).catch(() => {});
        }
      } catch (err) {
        dirty = true;
        console.warn('[uploadJobs] No se pudo guardar la ficha de la subida:', err?.message || err);
      } finally {
        saving = null;
      }
    })();
    return saving;
  }

  const timer = setInterval(() => {
    if (closed) return;
    job.updatedAt = Date.now();
    if (dirty || Date.now() - lastSaved >= SAVE_EVERY_MS) save();
  }, SAVE_EVERY_MS);

  stamp('uploading');
  activeHere.set(job.id, true);
  save();

  return {
    job,
    /** Opciones de reanudación para uploadFileChunked del archivo (o parte) `name` de `size` bytes. */
    chunkOptions(name, size) {
      const ch = job.chunk;
      const resume = ch && ch.name === name && ch.size === size && ch.fileId && ch.done > 0 ? { ...ch } : null;
      return {
        resume,
        onCheckpoint: (cp) => {
          job.chunk = { name: cp.name, size: cp.size, fileId: cp.fileId, parts: cp.parts, done: cp.done };
          dirty = true;
        },
      };
    },
    progress(pct) {
      const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      if (p !== job.pct) { job.pct = p; dirty = true; }
    },
    /**
     * Telegram ya no tenía algunos bloques: se retrocede al que falta (3 veces como mucho; después se
     * empieza ese archivo de cero con otro identificador). Devuelve el texto para la barra.
     */
    partsLost(err) {
      const info = lostPartsInfo(err) || { part: 0 };
      lostPartsRetries++;
      if (!job.chunk || lostPartsRetries > 3 || info.part === 0) {
        job.chunk = null;
      } else {
        job.chunk = { ...job.chunk, done: Math.min(job.chunk.done, info.part) };
      }
      dirty = true;
      save();
      return job.chunk
        ? `Telegram había perdido algunos bloques: se vuelven a enviar desde el ${Math.round((job.chunk.done / job.chunk.parts) * 100)}%…`
        : 'Telegram ya no conservaba lo subido de este archivo: se vuelve a enviar desde el principio…';
    },
    async interrupted(err) {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      activeHere.delete(job.id);
      stamp('interrupted', err?.errorMessage || err?.message || String(err || ''));
      await save(true);
    },
    async finished() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      activeHere.delete(job.id);
      if (saving) await saving.catch(() => {});
      if (msgId) await deleteUploadJob({ messageId: msgId });
    },
  };
}

/** Identificador de archivo de Telegram guardado como texto → el tipo que espera GramJS. */
export function fileIdFromString(str) {
  return bigInt(String(str));
}
