// src/ui/uploadResume.js
// «Subidas interrumpidas» en Administración › Subir archivos: subidas de Jellyfin / URL que se
// cortaron en este o en otro equipo de la misma cuenta. Se retoman con un botón, sin volver a pegar
// el enlace ni la clave: la ficha guardada en Telegram lo lleva todo (uploadJobs.js).
// «🔗 URL»: ver el enlace de origen y cambiarlo antes de retomar (mismo archivo, p. ej. si el servidor
// cambió de dirección o el enlace caducó) o la clave API de Jellyfin. El cambio se guarda en la ficha al
// reanudar. Si la clave de la ficha ya no vale se prueba la guardada en este equipo.
import { listUploadJobs, deleteUploadJob, isJobActiveHere, deviceId, STALE_MS } from '../upload/uploadJobs.js';
import { resolveJellyfinItem, saveJellyfinKey, getSavedJellyfinKey } from '../upload/jellyfinSource.js';
import { resolveDirectUrl } from '../upload/urlSource.js';
import { startUploadTask } from './uploadTasks.js';
import { describeRemoteSource, showInterruptedSourceModal } from './remoteSourceEdit.js';

const REFRESH_MS = 60000;
/** Orígenes cambiados con «🔗 URL» y aún sin retomar (id de la ficha → { source, file }). */
const changedSources = new Map();

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - (ts || 0)) / 1000));
  if (s < 60) return 'hace unos segundos';
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} días`;
}

/** Vuelve a abrir el origen (Jellyfin o URL) y comprueba que sigue siendo el mismo archivo. */
async function reopenSource(job) {
  const changed = changedSources.get(job.id);
  if (changed?.file && Number(changed.file.size) === Number(job.size)) return changed.file;
  const src = changed?.source || job.source || {};
  let file;
  if (src.kind === 'jellyfin') {
    const link = `${src.baseUrl}/Items/${src.itemId}/Download`;
    let key = src.apiKey || '';
    try {
      ({ file } = await resolveJellyfinItem(link, key));
    } catch (err) {
      // La clave de la ficha ya no vale: probar la guardada en este equipo (p. ej. cambiada después)
      const saved = getSavedJellyfinKey(src.baseUrl);
      if (!(err?.httpStatus === 401 || err?.httpStatus === 403) || !saved || saved === key) {
        if (err?.httpStatus === 401 || err?.httpStatus === 403) {
          throw new Error(`${err.message}. Pon la clave nueva con «🔗 URL › Cambiar clave».`);
        }
        throw err;
      }
      key = saved;
      ({ file } = await resolveJellyfinItem(link, key));
    }
    // Así este equipo también recuerda la clave para próximas subidas desde ese servidor
    if (key) { try { saveJellyfinKey(src.baseUrl, key); } catch (_) {} }
  } else if (src.kind === 'url') {
    ({ file } = await resolveDirectUrl(src.url));
  } else {
    throw new Error('Origen de la subida desconocido');
  }
  if (Number(file.size) !== Number(job.size)) {
    throw new Error(`El archivo de origen ha cambiado (antes ${job.size} bytes, ahora ${file.size}). Súbelo de nuevo desde el principio.`);
  }
  return file;
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.container
 * @param {object} opts.client
 * @param {object} opts.tg
 * @param {Function} opts.startBackgroundUpload  de adminUpload.js
 */
export function renderPendingUploads({ container, client, tg, startBackgroundUpload }) {
  if (!container) return;
  let timer = null;
  let busy = false;

  async function refresh() {
    if (!container.isConnected) { clearInterval(timer); return; }
    if (busy) return;
    let jobs = [];
    try { jobs = await listUploadJobs(); } catch (_) { jobs = []; }
    if (!container.isConnected) return;
    if (!jobs.length) { container.innerHTML = ''; return; }
    const me = deviceId();
    container.innerHTML = `
      <div style="background:rgba(59,130,246,0.10);border:1px solid rgba(59,130,246,0.35);border-radius:8px;padding:0.8rem 1rem;margin-bottom:1rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-bottom:0.4rem;">
          <strong>⏯ Subidas interrumpidas (${jobs.length})</strong>
          <button class="btn-secondary admin-btn-sm" data-focusable data-act="refresh" title="Actualizar">↻</button>
        </div>
        ${jobs.map((j, i) => {
          const here = isJobActiveHere(j.id);
          const fresh = Date.now() - (j.updatedAt || 0) < STALE_MS;
          const otherBusy = !here && j.status === 'uploading' && fresh && j.device !== me;
          const origin = j.source?.kind === 'jellyfin' ? 'Jellyfin' : 'URL';
          const state = here
            ? '▶ Subiendo en este equipo'
            : otherBusy
              ? `▶ Subiendo ahora en ${esc(j.deviceName || 'otro equipo')}`
              : `⏸ Cortada en ${esc(j.deviceName || 'otro equipo')} ${ago(j.updatedAt)}${j.error ? ` · ${esc(String(j.error).slice(0, 120))}` : ''}`;
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:0.6rem;padding:0.45rem 0;border-top:1px solid rgba(255,255,255,0.08);flex-wrap:wrap;">
              <div style="min-width:0;flex:1;">
                <div style="font-weight:600;word-break:break-all;">${esc(j.finalFilename || j.name)}</div>
                <div style="color:#aaa;font-size:0.82rem;">→ ${esc(j.target?.title || 'canal')} · ${j.pct || 0}% · ${origin}${changedSources.has(j.id) ? ' · <span style="color:#86efac;">enlace cambiado</span>' : ''}</div>
                <div style="color:#94a3b8;font-size:0.75rem;font-family:monospace;overflow-wrap:anywhere;">${esc(describeRemoteSource(changedSources.get(j.id)?.source || j.source))}</div>
                <div style="color:#cbd5e1;font-size:0.82rem;" data-status="${i}">${state}</div>
              </div>
              ${here ? '' : `
                <div style="display:flex;gap:0.4rem;">
                  <button class="btn-primary admin-btn-sm" data-focusable data-act="resume" data-i="${i}">▶ Reanudar</button>
                  <button class="btn-secondary admin-btn-sm" data-focusable data-act="source" data-i="${i}" title="Ver o cambiar el enlace de origen">🔗 URL</button>
                  <button class="btn-secondary admin-btn-sm" data-focusable data-act="discard" data-i="${i}">Descartar</button>
                </div>`}
            </div>`;
        }).join('')}
      </div>`;
    container.querySelector('[data-act="refresh"]')?.addEventListener('click', () => refresh());
    container.querySelectorAll('[data-act="resume"]').forEach(btn => btn.addEventListener('click', () => resume(jobs[Number(btn.dataset.i)], btn)));
    container.querySelectorAll('[data-act="source"]').forEach(btn => btn.addEventListener('click', () => editSource(jobs[Number(btn.dataset.i)], btn)));
    container.querySelectorAll('[data-act="discard"]').forEach(btn => btn.addEventListener('click', () => discard(jobs[Number(btn.dataset.i)], btn)));
  }

  function setRowStatus(btn, text, isError = false) {
    const el = container.querySelector(`[data-status="${btn.dataset.i}"]`);
    if (el) { el.textContent = text; el.style.color = isError ? '#fca5a5' : '#cbd5e1'; }
  }

  async function resume(job, btn) {
    if (!job || busy) return;
    const fresh = Date.now() - (job.updatedAt || 0) < STALE_MS;
    if (job.status === 'uploading' && fresh && job.device !== deviceId()) {
      if (!confirm(`Parece que ${job.deviceName || 'otro equipo'} la está subiendo ahora mismo. Si sigues, podría publicarse dos veces. ¿Retomarla aquí igualmente?`)) return;
    }
    busy = true;
    btn.disabled = true;
    setRowStatus(btn, job.source?.kind === 'jellyfin' ? 'Conectando con Jellyfin…' : 'Comprobando el enlace…');
    try {
      const file = await reopenSource(job);
      const changed = changedSources.get(job.id);
      if (changed) { job = { ...job, source: changed.source }; changedSources.delete(job.id); }
      const taskId = startUploadTask(`Subiendo: ${job.finalFilename}`, 'Retomando subida interrumpida…', job.pct || 0);
      startBackgroundUpload({
        existingTaskId: taskId,
        file,
        finalFilename: job.finalFilename,
        caption: job.caption,
        targetChannelId: job.target?.id,
        targetTitle: job.target?.title || '',
        videoAsDocument: !!job.videoAsDocument,
        client: client || tg?.getClient?.(),
        tg,
        resumeJob: job,
      });
      busy = false;
      setTimeout(refresh, 1500);
    } catch (err) {
      busy = false;
      btn.disabled = false;
      setRowStatus(btn, `No se pudo retomar: ${err?.message || err}`, true);
    }
  }

  function editSource(job, btn) {
    if (!job) return;
    showInterruptedSourceModal({
      job,
      source: changedSources.get(job.id)?.source || job.source,
      returnFocus: btn,
      onChanged: (source, file) => {
        changedSources.set(job.id, { source, file });
        refresh().then(() => container.querySelector(`[data-act="resume"][data-i="${btn.dataset.i}"]`)?.focus({ preventScroll: true }));
      },
    });
  }

  async function discard(job, btn) {
    if (!job) return;
    if (!confirm('Se olvida esta subida en todos los equipos. Lo que ya se había enviado no se publicará. ¿Descartarla?')) return;
    btn.disabled = true;
    await deleteUploadJob(job);
    changedSources.delete(job.id);
    refresh();
  }

  refresh();
  timer = setInterval(refresh, REFRESH_MS);
}
