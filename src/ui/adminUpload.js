// src/ui/adminUpload.js
// Módulo para configurar y realizar la subida de vídeos a canales ::tgstorage en segundo plano con barra inferior.
import { isMultiPartFile, uploadMultiPartFile, renderMultiPartResumeBadge } from "../upload/multiPartUpload.js";
import { promptTelegramAccountType, renderAccountSelectorInline } from "./telegramAccountModal.js";
import { getTelegramAccountType, setTelegramAccountType, hasConfiguredTelegramAccountType } from "../settings/account.js";
import { Buffer } from 'buffer';
import { Api, helpers } from 'telegram';
import { populateChannelSelect } from './uploadChannels.js';
import { openSportsUploadForm } from './sportsUpload.js';
import { probeVideo } from '../upload/videoProbe.js';
import { buildStandardCaption, prettyName, parseEpisode, isSeriesSynopsis, isGenericEpisodeTitle } from '../library/parse.js';
import { seriesNameFromFile } from '../library/titles.js';
import { fetchTmdbFullDetails, fetchSeasonEpisodes } from '../metadata/tmdb.js';
import { searchTmdbManual, cleanSearchName, extractTitleAndYear, parseTmdbId } from '../metadata/tmdb.js';
import { createKV } from '../core/kv.js';
import { showJellyfinUploadPanel } from './jellyfinUpload.js';
import { showUrlUploadPanel } from './urlUpload.js';
import { trackUploadJob, lostPartsInfo, fileIdFromString } from '../upload/uploadJobs.js';
import { renderPendingUploads } from './uploadResume.js';
import {
  startUploadTask,
  updateUploadTask,
  finishUploadTask,
  failUploadTask,
  isTaskCancelled,
  isTaskPaused,
  isTaskRestartRequested,
  clearTaskRestart,
  waitIfPaused,
} from './uploadTasks.js';

const kv = createKV();
const LIB_KEY = 'library_v2';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num <= 0) return '0 B';
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** ¿Es un MP4 que Telegram puede tratar como vídeo nativo? */
function extractMovieTags(name = '') {
  const tags = [];
  const resMatch = String(name).match(/\b(2160p|4k|1080p|720p|480p|576p|uhd)\b/i);
  if (resMatch) {
    const r = resMatch[1].toLowerCase() === 'uhd' || resMatch[1].toLowerCase() === '4k' ? '4K' : resMatch[1].toLowerCase();
    tags.push(`[${r}]`);
  }
  if (/\b(dual|multi)\b/i.test(String(name))) {
    tags.push('[Dual]');
  }
  return tags.length > 0 ? ` ${tags.join('')}` : '';
}

export function isVideoFile(file, fileName = '') {
  const name = String(fileName || file?.name || '').toLowerCase();
  const type = String(file?.type || '').toLowerCase();
  if (type.startsWith('video/')) return true;
  return /\.(mp4|m4v|mkv|webm|mov|avi|ts|m2ts|wmv|flv)$/i.test(name);
}

export function isMp4File(file, fileName = '') {
  return isVideoFile(file, fileName);
}

function estimateVideoDimensions(fileName = '', probedW = 0, probedH = 0) {
  if (probedW > 0 && probedH > 0) {
    return { w: probedW, h: probedH };
  }
  const name = String(fileName || '').toLowerCase();
  if (/\b(2160p|4k|uhd)\b/.test(name)) return { w: 3840, h: 2160 };
  if (/\b(1080p|fhd)\b/.test(name)) return { w: 1920, h: 1080 };
  if (/\b(720p|hd)\b/.test(name)) return { w: 1280, h: 720 };
  if (/\b(576p|480p|sd)\b/.test(name)) return { w: 720, h: 480 };
  return { w: 1280, h: 720 };
}

function parseEpisodeHelper(name = '', fallbackIdx = 1) {
  const ep = parseEpisode(name);
  if (ep.season > 0 || ep.episode > 0) return ep;
  const numSolo = name.match(/\b(\d{1,3})\b/);
  if (numSolo) return { season: 1, episode: parseInt(numSolo[1], 10) };
  return { season: 1, episode: fallbackIdx };
}

/**
 * Lee duración y dimensiones de un MP4 en el navegador mediante <video>.
 */
export async function ensureConnected(client) {
  try {
    if (client?.getSender) {
      const s = await client.getSender(client.session.dcId).catch(() => null);
      if (s && !s.isConnected?.()) {
        await s.connect().catch(() => {});
      }
    }
    if (client?.connect && (!client.connected || (client._sender && !client._sender.isConnected?.()))) {
      await client.connect().catch(() => {});
    }
  } catch (_) {}
}

export { probeVideo };

export function fitTelegramCaption(caption, maxLen = 1024) {
  const str = String(caption ?? '').trim();
  if (str.length <= maxLen) return str;
  const parts = str.split('\n\n');
  let current = '';
  for (const p of parts) {
    const candidate = current ? `${current}\n\n${p}` : p;
    if (candidate.length <= maxLen) current = candidate;
    else break;
  }
  if (!current) current = str.slice(0, maxLen - 3) + '…';
  return current;
}

export async function sendFileSafe(client, peer, options) {
  try {
    return await client.sendFile(peer, options);
  } catch (err) {
    const msg = String(err?.errorMessage || err?.message || err || '');
    if (msg.includes('RPCError 400') || msg.includes('CHANNEL_INVALID') || msg.includes('MEDIA_EMPTY')) {
      if (!options.forceDocument) {
        console.warn('[upload] sendFile falló con vídeo, reintentando como documento plano:', msg);
        const docOpts = {
          file: options.file,
          caption: options.caption,
          forceDocument: true,
          attributes: options.attributes?.filter(a => a.className === 'DocumentAttributeFilename') || [],
        };
        return await client.sendFile(peer, docOpts);
      }
    }
    throw err;
  }
}

export function extractMessageId(sentMsg) {
  if (!sentMsg) return null;
  if (typeof sentMsg.id === 'number') return sentMsg.id;
  if (Array.isArray(sentMsg)) {
    const last = sentMsg[sentMsg.length - 1];
    if (typeof last?.id === 'number') return last.id;
  }
  if (Array.isArray(sentMsg.updates)) {
    for (const u of sentMsg.updates) {
      if (typeof u.id === 'number') return u.id;
      if (u.message && typeof u.message.id === 'number') return u.message.id;
    }
  }
  return null;
}

export async function renderUploadTab({ mainPanel, client, tg, sync = null }) {
  mainPanel.innerHTML = `
    <div class="admin-panel-header">
      <div class="admin-panel-title">
        <h2>Subir archivos</h2>
        <p>Sube archivos de vídeo desde tu dispositivo directamente a tus canales ::tgstorage de Telegram, con metadatos de TMDB y subida concurrente en segundo plano.</p>
      </div>
      <div style="display:flex;gap:0.6rem;flex-wrap:wrap;align-items:center;">
        <input type="file" id="upload-file-input" accept="video/*,.mkv,.mp4,.avi,.mov,.m4v,.webm,.ts,.m2ts" multiple style="display:none;" />
        <button class="btn-primary" data-focusable id="btn-select-file">Cargar vídeo(s) del disco</button>
        <button class="btn-secondary" data-focusable id="btn-select-sports">⚽ Subir deporte / partido</button>
        <button class="btn-secondary" data-focusable id="btn-jellyfin-url">Subir desde Jellyfin</button>
        <button class="btn-secondary" data-focusable id="btn-direct-url">Subir desde URL</button>
      </div>
    </div>
    <div id="admin-upload-pending"></div>
    <div id="admin-upload-workspace">
      <p style="color:#aaa;">Selecciona uno o varios archivos de vídeo de tu disco para configurar su ficha técnica y canal de destino.</p>
    </div>
  `;
  const selectFileBtn = document.getElementById('btn-select-file');
  const fileInput = document.getElementById('upload-file-input');
  const workspace = document.getElementById('admin-upload-workspace');
  let sportsPick = false; // «Subir deporte»: los archivos elegidos van directos al formulario de deportes
  selectFileBtn?.addEventListener('click', () => {
    sportsPick = false;
    if (fileInput) fileInput.value = '';
    fileInput?.click();
  });
  document.getElementById('btn-select-sports')?.addEventListener('click', () => {
    sportsPick = true;
    if (fileInput) fileInput.value = '';
    fileInput?.click();
  });
  // Jellyfin y URL directa comparten el mismo flujo: archivo remoto → formulario de subida normal
  const openRemotePanel = (showPanel) => {
    const activeSync = sync || (typeof window !== 'undefined' ? window.sync : null);
    showPanel({
      workspace,
      beforeForm: async (remoteFile) => {
        if (!hasConfiguredTelegramAccountType()) {
          await promptTelegramAccountType({ client, fileName: remoteFile.name, fileSize: remoteFile.size, sync: activeSync });
        }
      },
      openForm: ({ file }) => renderSingleFileUploadForm({ workspace, file, client, tg, sync: activeSync }),
    });
  };
  document.getElementById('btn-jellyfin-url')?.addEventListener('click', () => openRemotePanel(showJellyfinUploadPanel));
  document.getElementById('btn-direct-url')?.addEventListener('click', () => openRemotePanel(showUrlUploadPanel));
  // Subidas de Jellyfin / URL cortadas en este o en otro equipo: se retoman sin volver a pegar el enlace
  renderPendingUploads({ container: document.getElementById('admin-upload-pending'), client, tg, startBackgroundUpload });
  fileInput?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    try {
      const activeSync = sync || (typeof window !== 'undefined' ? window.sync : null);
      if (!hasConfiguredTelegramAccountType()) {
        await promptTelegramAccountType({
          client,
          fileName: files[0]?.name || '',
          fileSize: files[0]?.size || 0,
          sync: activeSync,
        });
      }

      if (sportsPick) {
        await openSportsForm({ workspace, files, client, tg, sync: activeSync });
      } else if (files.length === 1) {
        await renderSingleFileUploadForm({ workspace, file: files[0], client, tg, sync: activeSync });
      } else {
        await renderMultiFileUploadForm({ workspace, files, client, tg, sync: activeSync });
      }
    } catch (err) {
      console.error('[adminUpload] Error preparando formulario de subida:', err);
      if (workspace) {
        workspace.innerHTML = `
          <div style="background:rgba(239,68,68,0.12);padding:1rem 1.25rem;border-radius:8px;border:1px solid rgba(239,68,68,0.3);color:#fca5a5;">
            <strong style="font-size:1rem;">Error al preparar la selección de archivos:</strong>
            <p style="margin:0.5rem 0 0.8rem 0;font-size:0.88rem;color:#fecaca;">${esc(err?.message || String(err))}</p>
            <button class="btn-secondary admin-btn-sm" id="btn-retry-file" data-focusable>Seleccionar de nuevo</button>
          </div>
        `;
        document.getElementById('btn-retry-file')?.addEventListener('click', () => {
          if (fileInput) fileInput.value = '';
          fileInput?.click();
        });
      }
    }
  });
}

/** Formulario de deportes (uno o varios archivos); «Película / Serie» vuelve al formulario normal. */
function openSportsForm({ workspace, files, client, tg, sync = null, preselectChannelId = '' }) {
  const onBack = () => (files.length === 1
    ? renderSingleFileUploadForm({ workspace, file: files[0], client, tg, sync })
    : renderMultiFileUploadForm({ workspace, files, client, tg, sync }));
  return openSportsUploadForm({ workspace, files, client, tg, sync, preselectChannelId, onBack, deps: { startBackgroundUpload, isVideoFile } });
}

/** Formulario para un único archivo */
async function renderSingleFileUploadForm({ workspace, file, client, tg, sync = null }) {
  const rawName = file.name;
  const epDetected = parseEpisode(rawName);
  const isEp = epDetected && (epDetected.episode > 0 || epDetected.season > 0);
  const parsedInfo = extractTitleAndYear(rawName);
  const cleanName = parsedInfo.title || cleanSearchName(rawName);
  const detectedSeriesName = isEp ? (seriesNameFromFile(rawName) || cleanName) : '';
  const detectedYear = parsedInfo.year || '';
  const fileExt = file.name.match(/\.([a-zA-Z0-9]{2,5})$/)?.[0] || '.mp4';
  const currentTmdbExtra = { director: '', writer: '', cast: '', imdbId: '', id: '' };
  workspace.innerHTML = `
    <div class="admin-upload-form">
      <div style="background:rgba(56,189,248,0.1);padding:0.9rem 1.2rem;border-radius:8px;border:1px solid rgba(56,189,248,0.25);display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;">
        <div>
          <strong style="color:#38bdf8;font-size:1.05rem;">${esc(file.name)}</strong>
          <div id="single-upload-size-info" style="color:#aaa;font-size:0.85rem;margin-top:0.2rem;">Tamaño: ${formatBytes(file.size)}${isMultiPartFile(file) ? ' · <span style="color:#38bdf8;font-weight:600;">⚡ Subida fragmentada multipart</span>' : ' · <span style="color:#4ade80;font-weight:600;">✅ Subida directa (1 archivo)</span>'}</div>
        </div>
        <button class="btn-secondary admin-btn-sm" data-focusable id="btn-change-file">Cambiar selección</button>
      </div>
      <div id="single-upload-account-selector-container" style="margin-top:0.6rem;"></div>
      <div id="single-upload-multipart-resume-info" style="margin-top:0.6rem;display:none;"></div>
      <div class="admin-field-group">
        <label>Buscar e identificar en TMDB:</label>
        <div style="display:flex;gap:0.6rem;">
          <select class="admin-select" data-focusable id="upload-tmdb-type" style="width:140px;flex:0 0 auto;">
            <option value="movie" ${!isEp ? 'selected' : ''}>Película</option>
            <option value="tv" ${isEp ? 'selected' : ''}>Serie / TV</option>
            <option value="collection">Colección</option>
            <option value="sport">Deporte / Partido</option>
          </select>
          <input type="text" class="admin-input" data-focusable id="upload-tmdb-query" value="${esc(cleanName)}" placeholder="Título o ID de TMDB (ej. Matrix o 603)" />
          <button class="btn-primary" data-focusable id="btn-run-tmdb-search" style="flex:0 0 auto;">Buscar</button>
        </div>
      </div>
      <div id="upload-tmdb-results" style="display:none;"></div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>ID de TMDB:</label>
          <input type="text" class="admin-input" data-focusable id="meta-tmdb-id" placeholder="Ej. 603" />
        </div>
        <div class="admin-field-group">
          <label>Puntuación TMDB (0 - 10):</label>
          <input type="number" step="0.1" class="admin-input" data-focusable id="meta-rating" placeholder="Ej. 8.2" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>Temporada / Episodio (si es serie):</label>
          <input type="text" class="admin-input" data-focusable id="meta-episode" value="${isEp ? `T${epDetected.season}·E${String(epDetected.episode).padStart(2, '0')}` : ''}" placeholder="Ej. T1·E01 o 1x01" />
        </div>
        <div class="admin-field-group">
          <label>Sección / Serie (en canales macro):</label>
          <input type="text" class="admin-input" data-focusable id="meta-section" value="${esc(detectedSeriesName)}" placeholder="${isEp ? 'Nombre de la serie (ej. El mentalista)' : 'Nombre de saga o sección (opcional)'}" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>Clasificación por edad:</label>
          <select class="admin-select" data-focusable id="meta-age-rating">
            <option value="APTA">APTA (Todos los públicos)</option>
            <option value="7">+7 años</option>
            <option value="12" selected>+12 años</option>
            <option value="16">+16 años</option>
            <option value="18">+18 años</option>
          </select>
        </div>
        <div class="admin-field-group">
          <label>Nombre final del archivo que verá Telegram:</label>
          <input type="text" class="admin-input" data-focusable id="meta-final-filename" value="${esc(isEp ? file.name : (detectedYear ? `${cleanName} (${detectedYear})${fileExt}` : file.name))}" />
        </div>
      </div>
      <div class="admin-field-group" id="group-meta-episodetitle" style="${isEp ? '' : 'display:none;'}">
        <label>Título del episodio (opcional):</label>
        <input type="text" class="admin-input" data-focusable id="meta-episodetitle" placeholder="Ej. No Need to Know" />
      </div>
      <div class="admin-field-group">
        <label>Sinopsis:</label>
        <textarea class="admin-textarea" data-focusable id="meta-synopsis" rows="3" placeholder="Sinopsis del título…"></textarea>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>Canal tgstorage de destino:</label>
          <select class="admin-select" data-focusable id="upload-target-channel">
            <option value="">Cargando canales tgstorage…</option>
          </select>
        </div>
        <div class="admin-field-group">
          <label>Modo de envío en Telegram:</label>
          <select class="admin-select" data-focusable id="upload-media-type">
            <option value="video" ${isVideoFile(file, file.name) ? 'selected' : ''}>🎬 Vídeo (reproducible en Telegram con streaming y carátula)</option>
            <option value="document" ${!isVideoFile(file, file.name) ? 'selected' : ''}>📁 Archivo / Documento (plano)</option>
          </select>
        </div>
      </div>
      <div style="margin-top:1.5rem;display:flex;gap:1rem;justify-content:flex-end;">
        <button class="btn-primary" data-focusable id="btn-start-upload" style="font-size:1rem;padding:0.6rem 1.6rem;">
          Iniciar subida a Telegram
        </button>
      </div>
    </div>
  `;
  document.getElementById('btn-change-file')?.addEventListener('click', () => {
    const input = document.getElementById('upload-file-input');
    if (input) input.value = '';
    input?.click();
  });
  setupTmdbSearch(cleanName, file, async (details) => {
    Object.assign(currentTmdbExtra, details);
    const typeSelect = document.getElementById('upload-tmdb-type');
    const isTv = typeSelect?.value === 'tv';
    if (isTv && details?.id) {
      const epVal = document.getElementById('meta-episode')?.value?.trim() || '';
      const finalFilename = document.getElementById('meta-final-filename')?.value?.trim() || file.name;
      const epParsed = parseEpisode(epVal) || parseEpisode(finalFilename) || parseEpisode(file.name);
      const sNum = (epParsed && epParsed.season > 0) ? epParsed.season : 1;
      const eNum = (epParsed && epParsed.episode > 0) ? epParsed.episode : null;
      if (eNum !== null) {
        try {
          const eps = await fetchSeasonEpisodes(details.id, sNum);
          const epData = eps?.find(x => x.episode_number === eNum);
          if (epData) {
            const epCleanTitle = (!isGenericEpisodeTitle(epData.name) ? epData.name : "") || "";
            currentTmdbExtra.episodeTitle = epCleanTitle;
            currentTmdbExtra.episodeOverview = epData.overview || "";
            const epTitleInput = document.getElementById("meta-episodetitle");
            if (epTitleInput && epCleanTitle) {
              epTitleInput.value = epCleanTitle;
            }
            const synInput = document.getElementById("meta-synopsis");
            if (synInput && epData.overview) {
              synInput.value = epData.overview;
            }
          }
        } catch (_) {}
      }
    }
  }, client);
  const triggerResumeCheck = async () => {
    if (!isMultiPartFile(file)) return;
    const container = document.getElementById('single-upload-multipart-resume-info');
    const targetSelect = document.getElementById('upload-target-channel');
    const targetChannelId = targetSelect?.value;
    if (!container || !targetChannelId) return;
    let targetPeer = null;
    if (tg?.peerOf && typeof targetChannelId === 'object') {
      targetPeer = tg.peerOf(targetChannelId);
    } else if (client && typeof client.getInputEntity === 'function') {
      try { targetPeer = await client.getInputEntity(targetChannelId); } catch (_) { targetPeer = targetChannelId; }
    } else {
      targetPeer = targetChannelId;
    }
    const finalFilename = document.getElementById('meta-final-filename')?.value?.trim() || file.name;
    await renderMultiPartResumeBadge({ container, client, peer: targetPeer, finalFilename, fileSize: file.size });
  };
  const updateAccountSelector = () => {
    const acctContainer = document.getElementById('single-upload-account-selector-container');
    const sizeInfoEl = document.getElementById('single-upload-size-info');
    if (sizeInfoEl) {
      sizeInfoEl.innerHTML = `Tamaño: ${formatBytes(file.size)}${isMultiPartFile(file) ? ' · <span style="color:#38bdf8;font-weight:600;">⚡ Subida fragmentada multipart</span>' : ' · <span style="color:#4ade80;font-weight:600;">✅ Subida directa (1 archivo)</span>'}`;
    }
    if (acctContainer) {
      renderAccountSelectorInline({
        container: acctContainer,
        file,
        sync: sync || (typeof window !== 'undefined' ? window.sync : null),
        onChange: () => {
          updateAccountSelector();
          triggerResumeCheck().catch(() => {});
        }
      });
    }
  };
  updateAccountSelector();

  await populateChannelSelect('upload-target-channel', client, isEp ? 'Series' : 'Películas');
  triggerResumeCheck().catch(() => {});
  const toSports = (channelId = '') => openSportsForm({ workspace, files: [file], client, tg, sync, preselectChannelId: channelId });
  document.getElementById('upload-tmdb-type')?.addEventListener('change', (e) => {
    if (e.target?.value === 'sport') { toSports(); return; }
    const isTv = e.target?.value === 'tv';
    populateChannelSelect('upload-target-channel', client, isTv ? 'Series' : 'Películas').then(() => triggerResumeCheck());
  });
  document.getElementById('upload-target-channel')?.addEventListener('change', () => {
    const targetSelect = document.getElementById('upload-target-channel');
    const selectedOpt = targetSelect?.selectedOptions?.[0];
    const cat = selectedOpt?.dataset?.category;
    if (cat === 'Deportes') { toSports(targetSelect.value); return; } // canal de deportes → formulario de partido
    const secInput = document.getElementById('meta-section');
    if (secInput && !secInput.value && (cat === 'Series' || isEp)) {
      secInput.value = document.getElementById('upload-tmdb-query')?.value?.trim() || detectedSeriesName || cleanName;
    }
    triggerResumeCheck().catch(() => {});
  });
  document.getElementById('meta-final-filename')?.addEventListener('blur', () => triggerResumeCheck().catch(() => {}));
  document.getElementById('btn-start-upload')?.addEventListener('click', () => {
    try {
      const finalFilename = document.getElementById('meta-final-filename')?.value?.trim() || file.name;
      const targetSelect = document.getElementById('upload-target-channel');
      const targetChannelId = targetSelect?.value;
      const targetTitle = targetSelect?.selectedOptions?.[0]?.text || 'tgstorage';
      if (!targetChannelId) {
        alert('Por favor, selecciona un canal de destino.');
        return;
      }
    const typeSelect = document.getElementById('upload-tmdb-type');
    const isTv = typeSelect?.value === 'tv';
    const epVal = document.getElementById('meta-episode')?.value?.trim() || '';
    const epParsed = parseEpisode(epVal) || parseEpisode(finalFilename) || parseEpisode(file.name);
    const hasEpisodeInfo = epParsed && (
      (Number.isInteger(epParsed.season) && epParsed.season > 0) ||
      (Number.isInteger(epParsed.episode) && epParsed.episode > 0)
    );
    const season = hasEpisodeInfo && Number.isInteger(epParsed.season) && epParsed.season > 0 ? epParsed.season : (isTv ? 1 : null);
    const episode = hasEpisodeInfo && Number.isInteger(epParsed.episode) && epParsed.episode > 0 ? epParsed.episode : null;
    let section = document.getElementById('meta-section')?.value?.trim() || '';
    if (!section && (isTv || isEp || season !== null)) {
      section = document.getElementById('upload-tmdb-query')?.value?.trim() || seriesNameFromFile(finalFilename) || seriesNameFromFile(file.name) || cleanName;
    }
    const isTvOrEp = isTv || isEp || season !== null;
    const synInputVal = document.getElementById("meta-synopsis")?.value?.trim() || "";
    const epSynopsisVal = isTvOrEp
      ? (synInputVal && !isSeriesSynopsis(synInputVal, currentTmdbExtra.overview) ? synInputVal : (currentTmdbExtra.episodeOverview || synInputVal || currentTmdbExtra.overview || ""))
      : (synInputVal || currentTmdbExtra.overview || "");
    const epTitleInputVal = document.getElementById("meta-episodetitle")?.value?.trim();
    const epTitleVal = isTvOrEp
      ? (!isGenericEpisodeTitle(epTitleInputVal) ? epTitleInputVal : (!isGenericEpisodeTitle(currentTmdbExtra.episodeTitle) ? currentTmdbExtra.episodeTitle : ""))
      : "";
    const caption = buildStandardCaption({
      fileName: finalFilename,
      season,
      episode,
      episodeTitle: epTitleVal,
      section: section || '',
      mediaType: isTvOrEp ? 'tv' : 'movie',
      tmdbId: document.getElementById('meta-tmdb-id')?.value?.trim() || currentTmdbExtra.id || '',
      imdbId: currentTmdbExtra.imdbId || '',
      director: currentTmdbExtra.director || '',
      writer: currentTmdbExtra.writer || '',
      cast: currentTmdbExtra.cast || '',
      rating: document.getElementById('meta-rating')?.value?.trim() || (currentTmdbExtra.rating ? String(currentTmdbExtra.rating) : ''),
      ageRating: document.getElementById('meta-age-rating')?.value || currentTmdbExtra.ageRating || '',
      synopsis: epSynopsisVal,
    });
    const mediaType = document.getElementById('upload-media-type')?.value || (isVideoFile(file, finalFilename) ? 'video' : 'document');
    const videoAsDocument = mediaType === 'document';
    alert(`Se ha iniciado la subida de "${finalFilename}" en segundo plano.\nPuedes seguir navegando mientras se procesa en la barra inferior.`);
    startBackgroundUpload({
      file,
      finalFilename,
      caption,
      targetChannelId,
      targetTitle,
      videoAsDocument,
      client,
      tg
    });
    } catch (err) {
      console.error('[adminUpload] Error al iniciar subida:', err);
      alert('Error al iniciar la subida: ' + (err?.message || String(err)));
    }
  });
}

/** Formulario para múltiples archivos (series / sagas) */
async function renderMultiFileUploadForm({ workspace, files, client, tg, sync = null }) {
  const totalSize = files.reduce((acc, f) => acc + (f.size || 0), 0);
  const firstParsed = extractTitleAndYear(files[0].name);
  const cleanName = firstParsed.title || cleanSearchName(files[0].name);
  const currentTmdbExtra = { director: '', writer: '', cast: '', imdbId: '', id: '' };
  // Ordenar archivos por nombre / número de episodio natural
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  // Temporada común detectada en los archivos (por defecto 1)
  const detectedSeason = files.map(f => parseEpisodeHelper(f.name, 1).season).find(s => s > 0) || 1;
  const commonSeason = detectedSeason;
  workspace.innerHTML = `
    <div class="admin-upload-form">
      <div style="background:rgba(56,189,248,0.1);padding:0.9rem 1.2rem;border-radius:8px;border:1px solid rgba(56,189,248,0.25);display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;">
        <div>
          <strong style="color:#38bdf8;font-size:1.05rem;">${files.length} archivos seleccionados</strong>
          <div style="color:#aaa;font-size:0.85rem;margin-top:0.2rem;">Tamaño total: ${formatBytes(totalSize)}</div>
        </div>
        <button class="btn-secondary admin-btn-sm" data-focusable id="btn-change-file">Cambiar selección</button>
      </div>
      <div id="multi-upload-account-selector-container" style="margin-top:0.6rem;"></div>
      <div class="admin-field-group">
        <label>Buscar serie o título en TMDB para todos los archivos:</label>
        <div style="display:flex;gap:0.6rem;">
          <select class="admin-select" data-focusable id="upload-tmdb-type" style="width:140px;flex:0 0 auto;">
            <option value="tv" selected>Serie / TV</option>
            <option value="movie">Película</option>
            <option value="collection">Colección</option>
            <option value="sport">Deporte / Partido</option>
          </select>
          <input type="text" class="admin-input" data-focusable id="upload-tmdb-query" value="${esc(cleanName)}" placeholder="Título de la serie en TMDB" />
          <button class="btn-primary" data-focusable id="btn-run-tmdb-search" style="flex:0 0 auto;">Buscar</button>
        </div>
      </div>
      <div id="upload-tmdb-results" style="display:none;"></div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>ID de TMDB común:</label>
          <input type="text" class="admin-input" data-focusable id="meta-tmdb-id" placeholder="Ej. 1399 (Game of Thrones)" />
        </div>
        <div class="admin-field-group">
          <label>Puntuación TMDB (0 - 10):</label>
          <input type="number" step="0.1" class="admin-input" data-focusable id="meta-rating" placeholder="Ej. 8.4" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>Sección / Serie (en canales macro):</label>
          <input type="text" class="admin-input" data-focusable id="meta-series-section" value="${esc(cleanName)}" placeholder="Nombre de la serie (ej. El mentalista)" />
        </div>
        <div class="admin-field-group">
          <label>Temporada común (si aplica):</label>
          <input type="number" class="admin-input" data-focusable id="meta-default-season" value="${commonSeason}" min="1" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label>Clasificación por edad:</label>
          <select class="admin-select" data-focusable id="meta-age-rating">
            <option value="APTA">APTA (Todos los públicos)</option>
            <option value="7">+7 años</option>
            <option value="12">+12 años</option>
            <option value="16" selected>+16 años</option>
            <option value="18">+18 años</option>
          </select>
        </div>
        <div class="admin-field-group">
          <label>Canal tgstorage de destino:</label>
          <select class="admin-select" data-focusable id="upload-target-channel">
            <option value="">Cargando canales tgstorage…</option>
          </select>
        </div>
      </div>
      <div class="admin-field-group">
        <label>Sinopsis común:</label>
        <textarea class="admin-textarea" data-focusable id="meta-synopsis" rows="2" placeholder="Sinopsis general de la serie…"></textarea>
      </div>
      <div class="admin-field-group" style="margin-top:1.2rem;">
        <label>Lista de archivos a procesar (${files.length}):</label>
        <div style="max-height: 220px; overflow-y: auto; background: rgba(0,0,0,0.25); border: 1px solid rgba(255,255,255,0.08); border-radius: 6px; padding: 0.5rem 0.8rem;">
          ${files.map((f, idx) => {
            const ep = parseEpisodeHelper(f.name, idx + 1);
            return `
              <div style="display: flex; justify-content: space-between; align-items: center; padding: 0.35rem 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 0.85rem;">
                <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 70%; color: #e2e8f0;">
                  ${idx + 1}. ${esc(f.name)}
                </span>
                <span style="color: #38bdf8; font-weight: 600;">
                  T${ep.season > 0 ? ep.season : commonSeason}·E${String(ep.episode).padStart(2, '0')} · ${formatBytes(f.size)}
                </span>
              </div>
            `;
          }).join('')}
        </div>
      </div>
      <div style="margin-top:1.5rem;display:flex;gap:1rem;justify-content:flex-end;">
        <button class="btn-primary" data-focusable id="btn-start-multi-upload" style="font-size:1rem;padding:0.6rem 1.6rem;">
          Iniciar subida en paralelo (${files.length} archivos)
        </button>
      </div>
    </div>
  `;
  document.getElementById('btn-change-file')?.addEventListener('click', () => {
    const input = document.getElementById('upload-file-input');
    if (input) input.value = '';
    input?.click();
  });
  setupTmdbSearch(cleanName, null, (details) => {
    Object.assign(currentTmdbExtra, details);
    const secInput = document.getElementById('meta-series-section');
    if (secInput && details?.name) {
      secInput.value = details.name;
    }
  }, client);
  const updateMultiAccountSelector = () => {
    const acctContainer = document.getElementById('multi-upload-account-selector-container');
    if (acctContainer) {
      renderAccountSelectorInline({
        container: acctContainer,
        file: null,
        sync: sync || (typeof window !== 'undefined' ? window.sync : null),
        onChange: () => {
          updateMultiAccountSelector();
        }
      });
    }
  };
  updateMultiAccountSelector();

  await populateChannelSelect('upload-target-channel', client, 'Series');
  const toSports = (channelId = '') => openSportsForm({ workspace, files, client, tg, sync, preselectChannelId: channelId });
  document.getElementById('upload-tmdb-type')?.addEventListener('change', (e) => { if (e.target?.value === 'sport') toSports(); });
  document.getElementById('upload-target-channel')?.addEventListener('change', (e) => {
    if (e.target?.selectedOptions?.[0]?.dataset?.category === 'Deportes') toSports(e.target.value);
  });
  document.getElementById('btn-start-multi-upload')?.addEventListener('click', async () => {
    const targetSelect = document.getElementById('upload-target-channel');
    const targetChannelId = targetSelect?.value;
    const targetTitle = targetSelect?.selectedOptions?.[0]?.text || 'tgstorage';
    if (!targetChannelId) {
      alert('Por favor, selecciona un canal de destino.');
      return;
    }
    const seriesName = document.getElementById('meta-series-section')?.value?.trim() || document.getElementById('upload-tmdb-query')?.value?.trim() || cleanName;
    const tmdbId = document.getElementById('meta-tmdb-id')?.value?.trim() || currentTmdbExtra.id || '';
    const rating = document.getElementById('meta-rating')?.value?.trim() || (currentTmdbExtra.rating ? String(currentTmdbExtra.rating) : '');
    const ageRating = document.getElementById('meta-age-rating')?.value || currentTmdbExtra.ageRating || '';
    const synopsis = document.getElementById('meta-synopsis')?.value?.trim() || currentTmdbExtra.overview || '';
    const defaultSeason = parseInt(document.getElementById('meta-default-season')?.value || '1', 10);
    const multiMediaType = document.getElementById('upload-multi-media-type')?.value || 'video';
    const forceDocument = multiMediaType === 'document';
    alert(`Se han encolado ${files.length} archivos para subida secuencial (uno a uno a velocidad máxima).\nPuedes seguir navegando mientras se procesan en la barra inferior.`);
    let episodesBySeason = new Map();
    if (tmdbId) {
      const distinctSeasons = [...new Set(files.map((f, idx) => parseEpisodeHelper(f.name, idx + 1).season || defaultSeason))];
      await Promise.all(distinctSeasons.map(async (sNum) => {
        try {
          const eps = await fetchSeasonEpisodes(tmdbId, sNum);
          episodesBySeason.set(sNum, eps || []);
        } catch (_) {
          episodesBySeason.set(sNum, []);
        }
      }));
    }
    // Encolar en la cola global FIFO secuencial de subidas (uno a uno a máxima velocidad)
    enqueueBatchUpload({
      files,
      seriesName,
      defaultSeason,
      tmdbId,
      rating,
      ageRating,
      synopsis,
      episodesBySeason,
      director: currentTmdbExtra.director || '',
      writer: currentTmdbExtra.writer || '',
      cast: currentTmdbExtra.cast || '',
      imdbId: currentTmdbExtra.imdbId || '',
      forceDocument,
      targetChannelId,
      targetTitle,
      client,
      tg
    });
  });
}

function setupTmdbSearch(initialQuery, file = null, onDetailsFetched = null, client = null) {
  const queryInput = document.getElementById('upload-tmdb-query');
  const typeSelect = document.getElementById('upload-tmdb-type');
  const resultsDiv = document.getElementById('upload-tmdb-results');
  const searchBtn = document.getElementById('btn-run-tmdb-search');
  async function executeSearch() {
    const q = queryInput?.value?.trim();
    if (!q) return;
    if (resultsDiv) {
      resultsDiv.style.display = 'block';
      resultsDiv.innerHTML = '<p style="color:#aaa;padding:0.5rem;">Buscando en TMDB…</p>';
    }
    const type = typeSelect?.value || 'movie';
    let res = null;
    try {
      res = await searchTmdbManual({ query: q, type });
    } catch (err) {
      if (resultsDiv) {
        resultsDiv.innerHTML = `<p style="color:#f87171;padding:0.5rem;">Error en TMDB: ${esc(err?.message || 'Fallo de conexión o clave no configurada')}</p>`;
      }
      return;
    }
    // Normalizar lista de resultados (admite tanto array directo como objeto con .results)
    const items = Array.isArray(res) ? res : (res?.results || []);
    if (!items.length) {
      if (resultsDiv) resultsDiv.innerHTML = '<p style="color:#aaa;padding:0.5rem;">No se encontraron resultados en TMDB.</p>';
      return;
    }
    if (resultsDiv) {
      resultsDiv.innerHTML = `
        <div style="max-height:240px;overflow-y:auto;background:rgba(0,0,0,0.4);border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:0.5rem;">
          ${items.map(item => {
            const title = item.name || item.title || '';
            const year = (item.date || item.release_date || item.first_air_date || '').slice(0, 4);
            const poster = item.poster || (item.poster_path ? `https://image.tmdb.org/t/p/w92${item.poster_path}` : '');
            const rating = Number(item.rating || item.vote_average || 0);
            return `
              <div class="tmdb-search-item" data-focusable tabindex="0" role="button" data-id="${item.id}" data-title="${esc(title)}" data-year="${esc(year)}" data-overview="${esc(item.overview || '')}" data-vote="${rating > 0 ? rating.toFixed(1) : ''}" style="display:flex;align-items:center;gap:0.8rem;padding:0.4rem;border-bottom:1px solid rgba(255,255,255,0.05);cursor:pointer;">
                ${poster ? `<img src="${poster}" style="width:36px;height:52px;object-fit:cover;border-radius:4px;" />` : '<div style="width:36px;height:52px;background:#333;border-radius:4px;"></div>'}
                <div style="flex:1;">
                  <strong style="color:#fff;font-size:0.9rem;">${esc(title)}</strong>
                  <span style="color:#aaa;font-size:0.8rem;">(${year || 'N/A'}) · ⭐ ${rating > 0 ? rating.toFixed(1) : '-'}</span>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
      resultsDiv.querySelectorAll('.tmdb-search-item').forEach(el => {
        const chooseItem = () => {
          const id = el.dataset.id;
          const title = el.dataset.title;
          const year = el.dataset.year;
          const overview = el.dataset.overview;
          const vote = el.dataset.vote;
          const tmdbIdInput = document.getElementById('meta-tmdb-id');
          if (tmdbIdInput) tmdbIdInput.value = id;
          const ratingInput = document.getElementById('meta-rating');
          if (ratingInput && vote) ratingInput.value = Number(vote).toFixed(1);
          const filenameInput = document.getElementById("meta-final-filename");
          const isTv = typeSelect?.value === "tv";
          const epDetectedInInput = parseEpisode(filenameInput?.value || "");
          const epDetectedInOrig = parseEpisode(file?.name || "");
          const isSeriesMode = isTv || (epDetectedInInput.episode > 0 || epDetectedInInput.season > 0) ||
                               (epDetectedInOrig.episode > 0 || epDetectedInOrig.season > 0);
          const synopsisInput = document.getElementById("meta-synopsis");
          if (synopsisInput && !isSeriesMode) synopsisInput.value = overview;
          // Si es serie, actualizar Sección / Serie con el nombre canónico de la serie
          const sectionInput = document.getElementById('meta-section');
          if (sectionInput && isSeriesMode) {
            sectionInput.value = title;
            populateChannelSelect('upload-target-channel', client, 'Series');
          }
          const seriesSectionInput = document.getElementById('meta-series-section');
          if (seriesSectionInput) {
            seriesSectionInput.value = title;
          }
          if (filenameInput) {
            const ext = filenameInput.value.match(/\.([a-zA-Z0-9]{2,5})$/)?.[0] || '.mp4';
            const hasEpTag = (epDetectedInInput.episode > 0 || epDetectedInInput.season > 0) ||
                             (epDetectedInOrig.episode > 0 || epDetectedInOrig.season > 0);
            if (isSeriesMode) {
              // Es una serie o episodio: NO destruir temporada/episodio con formato de película
              if (!epDetectedInInput.episode && hasEpTag) {
                const ep = epDetectedInInput.episode ? epDetectedInInput : epDetectedInOrig;
                const epCode = `${ep.season || 1}x${String(ep.episode).padStart(2, '0')}`;
                filenameInput.value = `${title} - ${epCode}${extractMovieTags(file?.name || '')}${ext}`;
              }
            } else {
              // Película: proponer [Título TMDB] ([Año]) [resolución][Dual].ext
              const originalName = file?.name || filenameInput.value || '';
              const tagsStr = extractMovieTags(originalName);
              filenameInput.value = year ? `${title} (${year})${tagsStr}${ext}` : `${title}${tagsStr}${ext}`;
            }
          }
          if (queryInput) queryInput.value = title;
          // Recuperar detalles completos de TMDB en segundo plano para reparto, director, etc.
          const itemType = isTv ? 'tv' : (typeSelect?.value === 'collection' ? 'collection' : 'movie');
          fetchTmdbFullDetails(itemType, id).then(details => {
            if (!details) return;
            if (typeof onDetailsFetched === 'function') {
              onDetailsFetched(details);
            }
            if (details.ageRating) {
              const ageSelect = document.getElementById('meta-age-rating');
              if (ageSelect) ageSelect.value = details.ageRating;
            }
            if (details.collection?.name) {
              const secInput = document.getElementById('meta-section');
              if (secInput && !isSeriesMode && !secInput.value) {
                secInput.value = details.collection.name;
              }
            }
          }).catch(err => {
            console.warn('[adminUpload] No se pudieron cargar detalles completos TMDB:', err);
          });
          resultsDiv.style.display = 'none';
        };
        el.addEventListener('click', chooseItem);
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ' || e.keyCode === 13 || e.keyCode === 23) {
            e.preventDefault();
            chooseItem();
          }
        });
      });
    }
  }
  searchBtn?.addEventListener('click', executeSearch);
  queryInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      executeSearch();
    }
  });
  // Si se dispone de un término inicial de al menos 2 caracteres, ejecutar búsqueda inicial automáticamente
  if (initialQuery && String(initialQuery).trim().length >= 2) {
    executeSearch().catch(() => {});
  }
}

/** Encola un lote de archivos en la cola global FIFO secuencial */
function enqueueBatchUpload({
  files,
  seriesName,
  defaultSeason,
  tmdbId,
  rating,
  ageRating,
  synopsis,
  episodesBySeason,
  director = '',
  writer = '',
  cast = '',
  imdbId = '',
  forceDocument = false,
  targetChannelId,
  targetTitle,
  client,
  tg
}) {
  files.forEach((file, idx) => {
    const epInfo = parseEpisodeHelper(file.name, idx + 1);
    const s = epInfo.season || defaultSeason;
    const e = epInfo.episode;
    const extMatch = file.name.match(/\.([a-zA-Z0-9]{2,5})$/);
    const ext = extMatch ? `.${extMatch[1]}` : '.mp4';
    // Respetar el nombre que puso el usuario: si ya trae temporada/episodio
    // (p. ej. "Reacher - 3x08 [1080p][Dual].mkv") se sube tal cual.
    // Solo se genera un nombre cuando el original no lo indica, conservando sus etiquetas.
    const ownEp = parseEpisode(file.name);
    const hasOwnEpisode = ownEp.season > 0 || ownEp.episode > 0;
    const finalFilename = hasOwnEpisode
      ? file.name
      : `${seriesName} - ${s}x${String(e).padStart(2, '0')}${extractMovieTags(file.name)}${ext}`;
    const seasonEps = episodesBySeason?.get?.(s) || [];
    const epData = seasonEps.find(x => x.episode_number === e);
    const epTitle = (!isGenericEpisodeTitle(epData?.name) ? epData.name : "") || "";
    const epOverview = epData?.overview || "";
    const caption = buildStandardCaption({
      fileName: finalFilename,
      season: s,
      episode: e,
      episodeTitle: epTitle,
      section: seriesName,
      mediaType: 'tv',
      tmdbId,
      imdbId,
      director,
      writer,
      cast,
      rating,
      ageRating,
      synopsis: epOverview || '',
    });
    const isVid = isVideoFile(file, finalFilename);
    const taskId = startUploadTask(`Subiendo: ${finalFilename}`, 'En cola (esperando turno)…', 0);
    startBackgroundUpload({
      existingTaskId: taskId,
      file,
      finalFilename,
      caption,
      targetChannelId,
      targetTitle,
      videoAsDocument: forceDocument || !isVid,
      client,
      tg
    });
  });
}

/**
 * Sube archivos a Telegram en bloques de 512 KB directamente desde el objeto File/Blob.
 * Evita el desbordamiento de memoria y el error "TypeError: Failed to fetch"
 * provocado por GramJS al intentar leer archivos grandes (> 2 GB) con Response.arrayBuffer().
 * Soporta archivos de hasta 4 GB para usuarios con Telegram Premium.
 */
async function uploadFileChunked(client, { file, name, onProgress, isCancelled, isPaused, waitIfPaused, isRestartRequested, workers, resume = null, onCheckpoint = null }) {
  const size = file.size;
  const fileName = name || file.name || "video.mp4";
  const LARGE_FILE_THRESHOLD = 10 * 1024 * 1024;
  const isLarge = size > LARGE_FILE_THRESHOLD;
  const partSize = 512 * 1024; // 512 KB por bloque (estándar máximo Telegram)
  const partCount = Math.ceil(size / partSize);
  let fileId;
  if (helpers?.readBigIntFromBuffer && helpers?.generateRandomBytes) {
    fileId = helpers.readBigIntFromBuffer(helpers.generateRandomBytes(8), true, true);
  } else {
    const arr = new Uint8Array(8);
    crypto.getRandomValues(arr);
    let id = 0n;
    for (let i = 0; i < 8; i++) {
      id = (id << 8n) | BigInt(arr[i]);
    }
    fileId = id;
  }
  // Reanudación (también desde otro equipo): mismo identificador de archivo y se sigue por el primer
  // bloque que no estaba confirmado. Si Telegram ya no los guarda, avisará al publicar (FILE_PART_X_MISSING).
  let resumeFrom = 0;
  if (isLarge && resume?.fileId && Number(resume.parts) === partCount && Number(resume.done) > 0) {
    try {
      fileId = fileIdFromString(resume.fileId);
      resumeFrom = Math.min(partCount, Math.floor(Number(resume.done)));
    } catch (_) { resumeFrom = 0; }
  }
  const doneParts = new Set();
  let donePrefix = resumeFrom;
  await ensureConnected(client);
  // Concurrencia óptima: en MTProto sobre WebSocket, entre 3 y 4 workers saturan la conexión
  // sin provocar saturación de búfer (bufferbloat), cuellos de botella ni cuelgues del socket.
  // Con 8-10 workers la sesión única se satura, disparando retrasos de Telegram y reintentos.
  const workerCount = Math.max(1, Math.min(
    workers || (size > 50 * 1024 * 1024 ? 4 : 3),
    4,
    partCount
  ));
  let nextPartIndex = resumeFrom;
  let uploadedBytes = Math.min(size, resumeFrom * partSize);
  let activeError = null;
  let isAborted = false;
  let abortReason = null;
  const checkAbort = () => {
    if (isAborted) throw (abortReason || new Error("Subida interrumpida"));
    if (typeof isCancelled === "function" && isCancelled()) {
      isAborted = true;
      abortReason = new Error("Subida cancelada por el usuario");
      throw abortReason;
    }
    if (typeof isRestartRequested === "function" && isRestartRequested()) {
      isAborted = true;
      abortReason = new Error("RESTART_REQUESTED");
      throw abortReason;
    }
    if (activeError) {
      isAborted = true;
      abortReason = activeError;
      throw abortReason;
    }
  };
  // Medición de velocidad y tiempo restante con suavizado EWMA (evita oscilaciones bruscas)
  const startTime = Date.now();
  let lastSpeedCalcTime = startTime;
  let lastCalcBytes = uploadedBytes;
  let smoothedSpeed = 0;
  let currentSpeedStr = "";
  let currentEtaStr = "";
  const updateSpeedAndEta = () => {
    const now = Date.now();
    const elapsedSec = (now - lastSpeedCalcTime) / 1000;
    if (elapsedSec >= 1.0) {
      const bytesDiff = uploadedBytes - lastCalcBytes;
      const instantSpeed = bytesDiff / elapsedSec;
      lastSpeedCalcTime = now;
      lastCalcBytes = uploadedBytes;
      smoothedSpeed = smoothedSpeed > 0
        ? (smoothedSpeed * 0.7) + (instantSpeed * 0.3)
        : instantSpeed;
      currentSpeedStr = `${formatBytes(smoothedSpeed)}/s`;
      const remainingBytes = Math.max(0, size - uploadedBytes);
      const remainingSec = smoothedSpeed > 0 ? Math.ceil(remainingBytes / smoothedSpeed) : 0;
      if (remainingSec >= 60) {
        const m = Math.floor(remainingSec / 60);
        const s = remainingSec % 60;
        currentEtaStr = `${m}m ${s}s`;
      } else {
        currentEtaStr = `${remainingSec}s`;
      }
    }
  };
  // Tras una pausa la velocidad se mide de nuevo (si no, se mezcla con el tiempo parado)
  const resetSpeedAfterPause = () => {
    lastSpeedCalcTime = Date.now();
    lastCalcBytes = uploadedBytes;
    smoothedSpeed = 0;
    currentSpeedStr = "";
    currentEtaStr = "";
  };
  async function uploadWorker() {
    while (nextPartIndex < partCount && !isAborted) {
      checkAbort();
      if (typeof waitIfPaused === "function") {
        const wasPaused = typeof isPaused === "function" && isPaused();
        await waitIfPaused();
        if (wasPaused) resetSpeedAfterPause();
        checkAbort();
        await ensureConnected(client);
      }
      const j = nextPartIndex++;
      if (j >= partCount || isAborted) break;
      const start = j * partSize;
      const end = Math.min(size, (j + 1) * partSize);
      const chunkBlob = file.slice(start, end);
      const arrayBuffer = await chunkBlob.arrayBuffer();
      const bytes = Buffer.from(arrayBuffer);
      let sent = false;
      let retries = 0;
      while (!sent && !isAborted) {
        checkAbort();
        if (typeof waitIfPaused === "function") {
          const wasPaused = typeof isPaused === "function" && isPaused();
          await waitIfPaused();
          if (wasPaused) resetSpeedAfterPause();
          checkAbort();
          await ensureConnected(client);
        }
        let sender = null;
        try {
          sender = await client.getSender(client.session.dcId);
          if (sender && !sender.isConnected?.()) {
            await sender.connect().catch(() => {});
          }
          const sendPromise = isLarge
            ? sender.send(new Api.upload.SaveBigFilePart({
                fileId,
                filePart: j,
                fileTotalParts: partCount,
                bytes,
              }))
            : sender.send(new Api.upload.SaveFilePart({
                fileId,
                filePart: j,
                bytes,
              }));
          let timerId = null;
          try {
            const timeoutPromise = new Promise((_, reject) => {
              timerId = setTimeout(() => reject(new Error("TIMEOUT_CHUNK_STALL")), 45000);
            });
            await Promise.race([sendPromise, timeoutPromise]);
            sent = true;
          } finally {
            if (timerId) clearTimeout(timerId);
          }
        } catch (err) {
          if (isAborted) break;
          retries++;
          if (err?.message === "TIMEOUT_CHUNK_STALL" || (sender && !sender.isConnected?.())) {
            console.warn(`[upload] Bloque ${j} congelado o socket desconectado, reconectando (intento ${retries})...`);
            try {
              if (sender && typeof sender.disconnect === 'function') await sender.disconnect().catch(() => {});
            } catch (_) {}
            await ensureConnected(client, { forceResetSenders: true });
            await new Promise(r => setTimeout(r, 800));
          } else if (err?.className === "FloodWaitError" || err?.errorMessage === "FLOOD_WAIT") {
            await new Promise(r => setTimeout(r, (err.seconds || 2) * 1000));
          } else if (typeof navigator !== "undefined" && navigator.onLine === false) {
            // Sin cobertura: esperar a que vuelva la red sin gastar intentos (no se queda colgado: sigue solo)
            retries--;
            await new Promise(r => { const t = setTimeout(r, 15000); window.addEventListener("online", () => { clearTimeout(t); r(); }, { once: true }); });
            await ensureConnected(client, { forceResetSenders: true });
          } else if (retries < 10) {
            await new Promise(r => setTimeout(r, 700 * Math.min(retries, 4)));
          } else {
            isAborted = true;
            activeError = err;
            throw err;
          }
        }
      }
      if (isAborted) break;
      uploadedBytes += (end - start);
      if (typeof onCheckpoint === "function") {
        doneParts.add(j);
        while (doneParts.has(donePrefix)) { doneParts.delete(donePrefix); donePrefix++; }
        try { onCheckpoint({ name: fileName, size, fileId: fileId.toString(), parts: partCount, done: donePrefix }); } catch (_) {}
      }
      if (typeof isPaused === "function" && isPaused()) {
        // Bloque que ya iba en camino al pulsar Pausar: cuenta, pero no se anuncia velocidad
        resetSpeedAfterPause();
        continue;
      }
      updateSpeedAndEta();
      if (typeof onProgress === "function") {
        onProgress(uploadedBytes / size, currentSpeedStr, currentEtaStr);
      }
    }
  }
  const workerPromises = Array.from({ length: workerCount }, () => uploadWorker());
  await Promise.all(workerPromises);
  return isLarge
    ? new Api.InputFileBig({
        id: fileId,
        parts: partCount,
        name: fileName,
      })
    : new Api.InputFile({
        id: fileId,
        parts: partCount,
        name: fileName,
        md5Checksum: "",
      });
}

async function publishMediaSafe({
  client,
  peer,
  file,
  finalFilename,
  inputFile,
  caption,
  videoAsDocument,
  taskId,
  setTaskStatus,
  isCancelled,
  isRestartRequested,
}) {
  const safeCaption = fitTelegramCaption(caption, 1024);
  const filenameAttr = new Api.DocumentAttributeFilename({ fileName: finalFilename });
  const checkAbort = () => {
    if (typeof isCancelled === "function" && isCancelled()) throw new Error("Subida cancelada por el usuario");
    if (typeof isRestartRequested === "function" && isRestartRequested()) throw new Error("RESTART_REQUESTED");
  };
  checkAbort();
  await ensureConnected(client);
  checkAbort();
  let sentMsg = null;
  let sentAsVideo = false;
  if (!videoAsDocument) {
    try {
      setTaskStatus("Preparando metadatos de vídeo…", 100);
      const videoInfo = await probeVideo(file, 6000);
      checkAbort();
      const dims = estimateVideoDimensions(finalFilename, videoInfo.width, videoInfo.height);
      const videoDuration = videoInfo.duration || 0;
      setTaskStatus("Publicando vídeo en Telegram…", 100);
      const videoAttr = new Api.DocumentAttributeVideo({
        duration: videoDuration,
        w: dims.w,
        h: dims.h,
        supportsStreaming: true,
      });
      const opts = {
        file: inputFile,
        caption: safeCaption,
        forceDocument: false,
        supportsStreaming: true,
        attributes: [videoAttr, filenameAttr],
      };
      if (videoInfo.thumb instanceof File) {
        opts.thumb = videoInfo.thumb;
      }
      try {
        await ensureConnected(client);
        checkAbort();
        const sendPromise = sendFileSafe(client, peer, opts);
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("TIMEOUT_SEND_VIDEO")), opts.thumb ? 35000 : 50000)
        );
        sentMsg = await Promise.race([sendPromise, timeoutPromise]);
        sentAsVideo = true;
      } catch (thumbOrVideoErr) {
        checkAbort();
        if (lostPartsInfo(thumbOrVideoErr)) throw thumbOrVideoErr;
        console.warn("[upload] Envío con vídeo/miniatura falló o excedió tiempo, reintentando sin miniatura:", thumbOrVideoErr?.message || thumbOrVideoErr);
        delete opts.thumb;
        await ensureConnected(client);
        checkAbort();
        const retryPromise = sendFileSafe(client, peer, opts);
        const retryTimeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("TIMEOUT_SEND_VIDEO_RETRY")), 50000)
        );
        sentMsg = await Promise.race([retryPromise, retryTimeout]);
        sentAsVideo = true;
      }
    } catch (e) {
      checkAbort();
      if (lostPartsInfo(e)) throw e; // reintentar como documento no sirve: faltan bloques
      console.warn("[upload] Falló publicación como vídeo, reintentando como documento plano:", e?.message || e);
      setTaskStatus("Reintentando publicación como documento en Telegram…", 100);
    }
  }
  if (!sentAsVideo) {
    checkAbort();
    await ensureConnected(client);
    checkAbort();
    const docPromise = sendFileSafe(client, peer, {
      file: inputFile,
      caption: safeCaption,
      forceDocument: true,
      attributes: [filenameAttr],
    });
    const docTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("TIMEOUT_SEND_DOCUMENT")), 60000)
    );
    sentMsg = await Promise.race([docPromise, docTimeout]);
  }
  return sentMsg;
}

const GLOBAL_UPLOAD_QUEUE = [];
let isGlobalUploadRunning = false;

async function processGlobalUploadQueue() {
  if (isGlobalUploadRunning) return;
  isGlobalUploadRunning = true;
  try {
    while (GLOBAL_UPLOAD_QUEUE.length > 0) {
      const taskItem = GLOBAL_UPLOAD_QUEUE[0];
      if (isTaskCancelled(taskItem.taskId)) {
        failUploadTask(taskItem.taskId, "Subida cancelada por el usuario");
        GLOBAL_UPLOAD_QUEUE.shift();
        continue;
      }
      try {
        await executeUploadTask(taskItem);
      } catch (err) {
        console.error("[uploadQueue] Error ejecutando subida:", err);
      } finally {
        GLOBAL_UPLOAD_QUEUE.shift();
      }
    }
  } finally {
    isGlobalUploadRunning = false;
  }
}

export async function startBackgroundUpload(params) {
  const {
    existingTaskId = null,
    finalFilename,
    targetTitle,
  } = params;
  const taskId = existingTaskId || startUploadTask(`Subiendo: ${finalFilename}`, `En cola (esperando turno)…`, 0);
  GLOBAL_UPLOAD_QUEUE.push({
    ...params,
    taskId,
  });
  processGlobalUploadQueue();
  return taskId;
}

async function executeUploadTask({
  taskId,
  file,
  finalFilename,
  caption,
  targetChannelId,
  targetTitle,
  videoAsDocument = false,
  client,
  tg,
  resumeJob = null,
}) {
  if (!client) {
    if (tg?.getClient) client = tg.getClient();
    else if (window.tg?.getClient) client = window.tg.getClient();
  }
  if (!client) {
    alert("Cliente de Telegram no disponible para realizar la subida.");
    return;
  }
  let currentPercent = 0;
  // Jellyfin / URL: ficha compartida en Telegram para poder retomarla en cualquier equipo (uploadJobs.js)
  const tracker = trackUploadJob({ file, resumeJob, finalFilename, caption, targetChannelId, targetTitle, videoAsDocument });
  const setTaskStatus = (status, percent = currentPercent) => {
    currentPercent = Math.max(0, Math.min(100, Number(percent) || 0));
    updateUploadTask(taskId, { title: `Subiendo: ${finalFilename}`, status, percent: currentPercent });
    tracker?.progress(currentPercent);
  };
  const chunkedUpload = (c, opts) => uploadFileChunked(c, { ...opts, ...(tracker?.chunkOptions(opts?.name, opts?.file?.size) || {}) });
  setTaskStatus(`Preparando subida a ${targetTitle}…`, 0);
  // Jellyfin / URL: la lectura del servidor de origen obedece a pausa y cancelación y avisa si hay mala red
  if (file?.isRemote && typeof file.attachTask === "function") {
    file.attachTask({
      taskId,
      isCancelled: () => isTaskCancelled(taskId),
      isPaused: () => isTaskPaused(taskId),
      waitIfPaused: () => waitIfPaused(taskId),
      onStatus: (msg) => setTaskStatus(msg),
    });
  }
  try {
    let peer = null;
    if (tg?.peerOf && typeof targetChannelId === "object") {
      try { peer = tg.peerOf(targetChannelId); } catch (_) {}
    }
    if (!peer && client?.getInputEntity) {
      try {
        peer = await client.getInputEntity(targetChannelId);
      } catch (_) {
        try {
          const clean = String(targetChannelId).replace(/^-100/, "").replace(/^-/, "");
          peer = await client.getInputEntity(`-100${clean}`);
        } catch (_) {}
      }
    }
    if (!peer) {
      peer = targetChannelId;
    }
    setTaskStatus(`Iniciando transferencia de ${formatBytes(file.size)}…`, 1);
    let uploadSuccess = false;
    while (!uploadSuccess) {
      if (isTaskCancelled(taskId)) {
        failUploadTask(taskId, "Subida cancelada por el usuario");
        await tracker?.finished();
        return;
      }
      clearTaskRestart(taskId);
      try {
        if (isTaskCancelled(taskId)) throw new Error("Subida cancelada por el usuario");
        if (isTaskRestartRequested(taskId)) throw new Error("RESTART_REQUESTED");
        let sentMsg = null;
        if (isMultiPartFile(file)) {
          let videoDuration = 0;
          try {
            const videoInfo = await probeVideo(file, 4000);
            videoDuration = videoInfo?.duration || 0;
          } catch (_) {}
          sentMsg = await uploadMultiPartFile({
            client,
            peer,
            file,
            finalFilename,
            caption,
            videoDuration,
            taskId,
            setTaskStatus,
            isCancelled: () => isTaskCancelled(taskId),
            isPaused: () => isTaskPaused(taskId),
            waitIfPaused: () => waitIfPaused(taskId),
            isRestartRequested: () => isTaskRestartRequested(taskId),
            uploadFileChunkedFn: chunkedUpload,
            sendFileSafeFn: sendFileSafe,
          });
        } else {
          const inputFile = await chunkedUpload(client, {
            file,
            name: finalFilename,
            isCancelled: () => isTaskCancelled(taskId),
            isPaused: () => isTaskPaused(taskId),
            waitIfPaused: () => waitIfPaused(taskId),
            isRestartRequested: () => isTaskRestartRequested(taskId),
            onProgress: (progress, speedStr, etaStr) => {
              if (isTaskCancelled(taskId)) throw new Error("Subida cancelada por el usuario");
              if (isTaskRestartRequested(taskId)) throw new Error("RESTART_REQUESTED");
              const pct = Math.min(99, Math.round(progress * 100));
              const uploadedBytes = Math.round(progress * file.size);
              const detailStr = speedStr ? ` · ${speedStr}${etaStr ? ` · Restante: ${etaStr}` : ""}` : "";
              setTaskStatus(`Subiendo: ${formatBytes(uploadedBytes)} / ${formatBytes(file.size)} (${pct}%)${detailStr}`, pct);
            }
          });
          if (isTaskCancelled(taskId)) throw new Error("Subida cancelada por el usuario");
          if (isTaskRestartRequested(taskId)) throw new Error("RESTART_REQUESTED");
          setTaskStatus("Registrando mensaje y metadatos en Telegram…", 100);
          sentMsg = await publishMediaSafe({
            client,
            peer,
            file,
            finalFilename,
            inputFile,
            caption,
            videoAsDocument,
            taskId,
            setTaskStatus,
            isCancelled: () => isTaskCancelled(taskId),
            isRestartRequested: () => isTaskRestartRequested(taskId),
          });
        }
        const messageId = extractMessageId(sentMsg);
        if (!messageId && !sentMsg?.__sentWithNoise) {
          throw new Error("Telegram no devolvió el identificador del mensaje; no se puede confirmar que el archivo se publicara en el canal");
        }
        finishUploadTask(taskId, `✅ Subida completada con éxito en ${targetTitle}`);
        await tracker?.finished();
        console.log("[upload] Subida finalizada:", { finalFilename, messageId, targetTitle });
        try { window.dispatchEvent(new CustomEvent('tgvideo:new-upload-completed', { detail: { channelId: targetChannelId, title: targetTitle, messageId } })); } catch (_) {}
        // No borrar LIB_KEY: preserva la caché de la biblioteca para arranque en 0 ms.
        uploadSuccess = true;
      } catch (err) {
        if (err?.message === "RESTART_REQUESTED" || isTaskRestartRequested(taskId)) {
          clearTaskRestart(taskId);
          if (tracker) tracker.job.chunk = null;
          setTaskStatus("🔄 Reiniciando subida desde el 0%…", 0);
          await new Promise(r => setTimeout(r, 600));
          continue;
        }
        if (isTaskCancelled(taskId) || err?.message === "Subida cancelada por el usuario") {
          failUploadTask(taskId, "Subida cancelada por el usuario");
          await tracker?.finished();
          return;
        }
        if (tracker && lostPartsInfo(err)) {
          setTaskStatus(tracker.partsLost(err));
          await new Promise(r => setTimeout(r, 600));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    console.error("[upload] Error en la subida en segundo plano:", err);
    failUploadTask(taskId, `Error: ${err?.errorMessage || err?.message || "Error en subida"}${tracker ? " · Puedes retomarla desde cualquier equipo en Administración › Subir archivos" : ""}`);
    await tracker?.interrupted(err);
  } finally {
    try { file?.detachTask?.(); } catch (_) {}
  }
}
