// src/ui/sportsUpload.js
// Formulario "Deporte / Partido" de Administración › Subir archivos.
// Sirve para uno o varios archivos (p. ej. 1ª y 2ª parte del mismo partido) y para archivos
// remotos (Jellyfin / URL). Solo ofrece canales "<Nombre>::Deportes::tgstorage" propios
// (Fútbol::Deportes::tgstorage, Baloncesto::Deportes::tgstorage, Champions:Fútbol::Deportes::tgstorage…)
// y nunca el canal interno de la agenda de Eventos. No usa TMDB.
import { renderAccountSelectorInline } from './telegramAccountModal.js';
import { populateChannelSelect } from './uploadChannels.js';
import { startUploadTask } from './uploadTasks.js';
import {
  SPORT_PARTS, buildSportsCaption, buildSportsFileName, sportsSectionName, seasonLabelFor,
  guessDateFromName, guessPartFromName, guessTeamsFromName,
} from '../upload/sportsCaption.js';
import { saveSportsArt } from '../sports/sportsArtSync.js';
import { competitionKey } from '../sports/sportsArtKeys.js';
import { getArtEntry } from '../sports/sportsArtStore.js';

const PREFS_KEY = 'tgvideo_sports_upload_prefs';
const MAX_RECENT = 12;

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 0 : 2)} ${units[i]}`;
}

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (_) { return {}; }
}

function savePrefs(p) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (_) {}
}

function pushRecent(list, value) {
  const v = String(value || '').trim();
  if (!v) return Array.isArray(list) ? list : [];
  const out = [v, ...(Array.isArray(list) ? list : []).filter(x => String(x).toLowerCase() !== v.toLowerCase())];
  return out.slice(0, MAX_RECENT);
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function extOf(name) {
  return String(name || '').match(/\.([a-zA-Z0-9]{2,5})$/)?.[0] || '.mp4';
}

/** Partes por defecto: la que indique el nombre; si no, completo (1 archivo) o 1ª, 2ª… por orden. */
function defaultParts(files) {
  const guessed = files.map(f => guessPartFromName(f.name));
  if (files.length === 1) return [guessed[0] || 'Partido completo'];
  const order = ['1ª parte', '2ª parte', 'Prórroga', 'Penaltis'];
  let next = 0;
  return guessed.map(g => g || order[next++] || 'Otro');
}

function partOptions(selected) {
  return SPORT_PARTS.map(p => `<option value="${esc(p)}" ${p === selected ? 'selected' : ''}>${esc(p)}</option>`).join('');
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.workspace
 * @param {Array<File|object>} opts.files      archivos locales o RemoteFile
 * @param {object} opts.client
 * @param {object} opts.tg
 * @param {object} [opts.sync]
 * @param {string} [opts.preselectChannelId]
 * @param {()=>void} [opts.onBack]            volver al formulario de película/serie
 * @param {object} opts.deps                  { startBackgroundUpload, isVideoFile }
 */
export async function openSportsUploadForm({ workspace, files, client, tg, sync = null, preselectChannelId = '', onBack = null, deps = {} }) {
  if (!workspace || !Array.isArray(files) || !files.length) return;
  const { startBackgroundUpload, isVideoFile = () => true } = deps;
  const prefs = loadPrefs();
  const sorted = [...files].sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' }));
  const totalSize = sorted.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
  const firstName = sorted[0]?.name || '';
  const guessedDate = sorted.map(f => guessDateFromName(f.name)).find(Boolean) || todayIso();
  const teams = sorted.map(f => guessTeamsFromName(f.name)).find(Boolean) || null;
  const parts = defaultParts(sorted);
  const allVideo = sorted.every(f => isVideoFile(f, f.name));
  const isRemote = sorted.length === 1 && sorted[0]?.origin;

  workspace.innerHTML = `
    <div class="admin-upload-form sports-upload-form">
      <div style="background:rgba(34,197,94,0.1);padding:0.9rem 1.2rem;border-radius:8px;border:1px solid rgba(34,197,94,0.3);display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;">
        <div style="min-width:0;">
          <strong style="color:#4ade80;font-size:1.05rem;">⚽ Subir deporte · ${sorted.length === 1 ? esc(firstName) : `${sorted.length} archivos`}</strong>
          <div style="color:#aaa;font-size:0.85rem;margin-top:0.2rem;">Tamaño${sorted.length > 1 ? ' total' : ''}: ${formatBytes(totalSize)}${isRemote ? ` · Origen: ${esc(sorted[0].origin === 'jellyfin' ? 'Jellyfin' : 'URL')} (se transmite directo a Telegram)` : ''}</div>
        </div>
        ${typeof onBack === 'function' ? '<button class="btn-secondary admin-btn-sm" data-focusable id="btn-sports-back">Película / Serie</button>' : ''}
      </div>
      <div id="sports-upload-account-selector" style="margin-top:0.6rem;"></div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="sp-channel">Canal de deportes de destino:</label>
          <select class="admin-select" data-focusable id="sp-channel"><option value="">Cargando canales de deportes…</option></select>
        </div>
        <div class="admin-field-group">
          <label for="sp-sport">Deporte:</label>
          <input type="text" class="admin-input" data-focusable id="sp-sport" list="sp-sport-list" value="${esc(prefs.sport || '')}" placeholder="Ej. Fútbol" />
          <datalist id="sp-sport-list">${(prefs.sports || []).map(s => `<option value="${esc(s)}"></option>`).join('')}</datalist>
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="sp-competition">Competición <span style="color:#888;font-weight:normal;">(da nombre a la ficha)</span>:</label>
          <input type="text" class="admin-input" data-focusable id="sp-competition" list="sp-competition-list" value="${esc(prefs.competition || '')}" placeholder="Ej. Mundial 2026, LaLiga, Champions League" />
          <datalist id="sp-competition-list">${(prefs.competitions || []).map(s => `<option value="${esc(s)}"></option>`).join('')}</datalist>
        </div>
        <div class="admin-field-group">
          <label for="sp-round">Jornada o ronda (opcional):</label>
          <input type="text" class="admin-input" data-focusable id="sp-round" placeholder="Ej. 15 (jornada), Octavos (ida), Final" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="sp-home">Equipo local:</label>
          <input type="text" class="admin-input" data-focusable id="sp-home" list="sp-team-list" value="${esc(teams?.home || '')}" placeholder="Ej. Real Madrid" />
        </div>
        <div class="admin-field-group">
          <label for="sp-away">Equipo visitante:</label>
          <input type="text" class="admin-input" data-focusable id="sp-away" list="sp-team-list" value="${esc(teams?.away || '')}" placeholder="Ej. FC Barcelona" />
        </div>
        <datalist id="sp-team-list">${(prefs.teams || []).map(s => `<option value="${esc(s)}"></option>`).join('')}</datalist>
      </div>
      <div class="admin-field-group">
        <label for="sp-event">Nombre del evento <span style="color:#888;font-weight:normal;">(solo si no es un partido entre dos equipos: GP de Mónaco, Maratón de Valencia…)</span>:</label>
        <input type="text" class="admin-input" data-focusable id="sp-event" placeholder="Ej. GP de Mónaco" />
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="sp-date">Fecha del partido:</label>
          <input type="date" class="admin-input" data-focusable id="sp-date" value="${esc(guessedDate)}" />
        </div>
        <div class="admin-field-group">
          <label for="sp-season">Temporada de liga <span style="color:#888;font-weight:normal;">(opcional; vacía en torneos como un Mundial)</span>:</label>
          <input type="text" class="admin-input" data-focusable id="sp-season" value="" placeholder="Ej. ${esc(seasonLabelFor(guessedDate))}" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="sp-result">Resultado (opcional, se ve en la ficha):</label>
          <input type="text" class="admin-input" data-focusable id="sp-result" placeholder="Ej. 2-1" />
        </div>
        <div class="admin-field-group">
          <label for="sp-media-type">Modo de envío en Telegram:</label>
          <select class="admin-select" data-focusable id="sp-media-type">
            <option value="video" ${allVideo ? 'selected' : ''}>🎬 Vídeo (streaming y carátula)</option>
            <option value="document" ${!allVideo ? 'selected' : ''}>📁 Archivo / Documento</option>
          </select>
        </div>
      </div>
      <div class="admin-field-group">
        <label>${sorted.length === 1 ? 'Contenido del vídeo:' : `Contenido de cada archivo (${sorted.length}), en orden de subida:`}</label>
        <div style="background:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.08);border-radius:6px;padding:0.4rem 0.8rem;max-height:260px;overflow-y:auto;">
          ${sorted.map((f, i) => `
            <div style="display:flex;align-items:center;gap:0.6rem;padding:0.35rem 0;border-bottom:1px solid rgba(255,255,255,0.05);flex-wrap:wrap;">
              <span style="flex:1 1 14rem;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e2e8f0;font-size:0.85rem;" title="${esc(f.name)}">${i + 1}. ${esc(f.name)} · ${formatBytes(f.size)}</span>
              <select class="admin-select sp-part" data-focusable data-idx="${i}" style="flex:0 0 12rem;">${partOptions(parts[i])}</select>
            </div>`).join('')}
        </div>
      </div>
      <div class="admin-field-group">
        <label for="sp-synopsis">Descripción (opcional; si la dejas vacía se genera sola):</label>
        <textarea class="admin-textarea" data-focusable id="sp-synopsis" rows="2" placeholder="Ej. Partido aplazado de la jornada 15…"></textarea>
      </div>
      <div class="admin-field-group">
        <label>Imágenes (opcional; se guardan para todos en este canal y en la videoteca):</label>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr));gap:0.6rem;">
          <div><div style="font-size:0.8rem;color:#aaa;margin-bottom:0.25rem;">Imagen del partido</div>
            <input type="url" class="admin-input" data-focusable id="sp-art-match-url" placeholder="https://… (o elige un archivo)" />
            <input type="file" data-focusable id="sp-art-match-file" accept="image/*" style="margin-top:0.3rem;color:#ccc;font-size:0.8rem;" /></div>
          <div><div style="font-size:0.8rem;color:#aaa;margin-bottom:0.25rem;" id="sp-art-comp-label">Portada de la competición</div>
            <input type="url" class="admin-input" data-focusable id="sp-art-comp-url" placeholder="https://… (o elige un archivo)" />
            <input type="file" data-focusable id="sp-art-comp-file" accept="image/*" style="margin-top:0.3rem;color:#ccc;font-size:0.8rem;" /></div>
        </div>
      </div>
      <div id="sp-preview" style="background:rgba(255,255,255,0.04);border:1px dashed rgba(255,255,255,0.15);border-radius:8px;padding:0.7rem 1rem;font-size:0.85rem;color:#ccc;"></div>
      <p id="sp-status" role="status" style="color:#fca5a5;min-height:1.2em;margin:0.5rem 0;"></p>
      <div style="display:flex;gap:1rem;justify-content:flex-end;">
        <button class="btn-primary" data-focusable id="btn-sports-upload" style="font-size:1rem;padding:0.6rem 1.6rem;">Iniciar subida a Telegram${sorted.length > 1 ? ` (${sorted.length} archivos)` : ''}</button>
      </div>
    </div>
  `;

  const $ = (id) => workspace.querySelector(`#${id}`);
  const channelSelect = $('sp-channel');
  const sportInput = $('sp-sport');
  const statusEl = $('sp-status');

  $('btn-sports-back')?.addEventListener('click', () => onBack?.());

  // Cuenta de Telegram (normal / premium) igual que en el formulario normal
  const renderAccount = () => renderAccountSelectorInline({
    container: $('sports-upload-account-selector'),
    file: sorted.length === 1 ? sorted[0] : null,
    sync: sync || (typeof window !== 'undefined' ? window.sync : null),
    onChange: renderAccount,
  });
  renderAccount();

  const readData = () => ({
    sport: sportInput.value.trim(),
    competition: $('sp-competition').value.trim(),
    round: $('sp-round').value.trim(),
    home: $('sp-home').value.trim(),
    away: $('sp-away').value.trim(),
    eventName: $('sp-event').value.trim(),
    date: $('sp-date').value,
    seasonLabel: $('sp-season').value.trim(),
    result: $('sp-result').value.trim(),
    synopsis: $('sp-synopsis').value.trim(),
  });
  const partOf = (i) => workspace.querySelector(`.sp-part[data-idx="${i}"]`)?.value || 'Partido completo';

  const renderPreview = () => {
    const d = readData();
    const compLabel = $('sp-art-comp-label');
    if (compLabel) compLabel.textContent = getArtEntry(competitionKey(d.sport, d.competition)) ? 'Portada de la competición (ya tiene; se sustituirá)' : 'Portada de la competición';
    const opt = channelSelect.selectedOptions?.[0];
    const isMacro = opt?.dataset?.macro === 'true';
    const names = sorted.map((f, i) => buildSportsFileName({ ...d, part: partOf(i) }, extOf(f.name)));
    $('sp-preview').innerHTML = `
      <div><strong style="color:#4ade80;">Ficha:</strong> ${esc(isMacro || !opt ? sportsSectionName(d) : (opt.dataset.name || opt.textContent))}</div>
      <div style="color:#888;margin:0.2rem 0 0.35rem;">${isMacro ? 'Cada competición tiene su propia ficha dentro del canal; los partidos y sus partes quedan dentro, ordenados por fecha.' : opt ? 'Canal dedicado: todo el canal es una ficha y este vídeo se añade a ella.' : ''}</div>
      ${names.map(n => `<div style="overflow-wrap:anywhere;">📄 ${esc(n)}</div>`).join('')}`;
  };

  // La temporada de liga no se rellena sola (un Mundial no la lleva); la fecha solo actualiza la sugerencia
  $('sp-date').addEventListener('change', () => {
    $('sp-season').placeholder = `Ej. ${seasonLabelFor($('sp-date').value)}`;
    renderPreview();
  });
  workspace.querySelectorAll('input, textarea, select').forEach(el => {
    el.addEventListener('input', renderPreview);
    el.addEventListener('change', renderPreview);
  });

  const fillSportFromChannel = () => {
    const opt = channelSelect.selectedOptions?.[0];
    const group = opt?.dataset?.group || '';
    // "Fútbol::Deportes" → grupo Fútbol; "Champions:Fútbol::Deportes" → grupo Fútbol
    if (group && group !== 'Sin grupo' && (!sportInput.value || sportInput.dataset.auto === '1')) {
      sportInput.value = group;
      sportInput.dataset.auto = '1';
    }
  };
  sportInput.addEventListener('input', () => { sportInput.dataset.auto = '0'; });
  channelSelect.addEventListener('change', () => { fillSportFromChannel(); renderPreview(); });

  const list = await populateChannelSelect('sp-channel', client, 'Deportes', {
    onlyCategory: 'Deportes',
    selectedId: preselectChannelId || prefs.channelId || '',
    emptyText: 'No hay canales de deportes: crea uno llamado «Nombre::Deportes::tgstorage»',
  });
  if (!document.body.contains(channelSelect)) return;
  if (!sportInput.value) sportInput.dataset.auto = '1';
  fillSportFromChannel();
  renderPreview();
  if (!list.length) statusEl.textContent = 'Crea en Telegram un canal tipo «Fútbol::Deportes::tgstorage» (sirve cualquier nombre antes de ::Deportes::tgstorage) y vuelve a abrir este formulario.';

  $('btn-sports-upload').addEventListener('click', () => {
    statusEl.textContent = '';
    const targetChannelId = channelSelect.value;
    const targetTitle = channelSelect.selectedOptions?.[0]?.text || 'tgstorage';
    const d = readData();
    if (!targetChannelId) { statusEl.textContent = 'Selecciona un canal de deportes de destino.'; channelSelect.focus(); return; }
    if (!(d.home && d.away) && !d.eventName) {
      statusEl.textContent = 'Indica los dos equipos o, si no es un partido, el nombre del evento.';
      $(d.home ? 'sp-away' : 'sp-home').focus();
      return;
    }
    if (!d.date) { statusEl.textContent = 'Indica la fecha del partido.'; $('sp-date').focus(); return; }
    if (channelSelect.selectedOptions?.[0]?.dataset?.macro === 'true' && !d.competition) {
      statusEl.textContent = 'Indica la competición (p. ej. «Mundial 2026»): es el nombre de la ficha donde se guarda el partido.';
      $('sp-competition').focus();
      return;
    }
    if (typeof startBackgroundUpload !== 'function') { statusEl.textContent = 'No se pudo iniciar la subida.'; return; }

    const p = loadPrefs();
    savePrefs({
      ...p,
      sport: d.sport,
      competition: d.competition,
      channelId: targetChannelId,
      sports: pushRecent(p.sports, d.sport),
      competitions: pushRecent(p.competitions, d.competition),
      teams: pushRecent(pushRecent(p.teams, d.away), d.home),
    });

    const videoAsDocument = $('sp-media-type').value === 'document';
    sorted.forEach((file, i) => {
      const part = partOf(i);
      // En el caption el nombre lleva la fecha con "/" (19/07/2026); el archivo real de Telegram la
      // lleva con "-" porque "/" no es válido en nombres de archivo al descargar.
      const captionName = buildSportsFileName({ ...d, part }, extOf(file.name));
      const finalFilename = buildSportsFileName({ ...d, part }, extOf(file.name), { forDisk: true });
      const caption = buildSportsCaption({ ...d, part, fileName: captionName });
      const params = { file, finalFilename, caption, targetChannelId, targetTitle, videoAsDocument, client, tg };
      if (sorted.length > 1) params.existingTaskId = startUploadTask(`Subiendo: ${finalFilename}`, 'En cola (esperando turno)…', 0);
      startBackgroundUpload(params);
    });
    // Imágenes del partido / competición: se guardan en paralelo a la subida (foto en este canal de
    // deportes propio + videoteca). Nunca en canales externos.
    const channel = list.find(c => String(c.id) === String(targetChannelId)) || { id: targetChannelId };
    // Competición de la portada = la de la ficha: la escrita o, en un canal dedicado, el nombre del canal
    const fichaName = d.competition || channelSelect.selectedOptions?.[0]?.dataset?.name || targetTitle.split('::')[0];
    const arts = [
      { kind: 'match', url: $('sp-art-match-url').value.trim(), blob: $('sp-art-match-file').files?.[0] || null },
      { kind: 'competition', url: $('sp-art-comp-url').value.trim(), blob: $('sp-art-comp-file').files?.[0] || null },
    ].filter(a => a.blob || /^https?:\/\//i.test(a.url));
    for (const a of arts) {
      saveSportsArt({ kind: a.kind, sport: d.sport, competition: a.kind === 'match' ? d.competition : fichaName, date: d.date, home: d.home, away: d.away, eventName: d.eventName }, { blob: a.blob, url: a.url, channel })
        .then(res => { if (!res.ok || !res.shared) console.warn('[sportsArt]', res.message); })
        .catch(e => console.warn('[sportsArt] No se pudo guardar la imagen', e?.message || e));
    }
    alert(sorted.length === 1
      ? `Se ha iniciado la subida de "${buildSportsFileName({ ...d, part: partOf(0) }, extOf(sorted[0].name))}" en segundo plano.\nPuedes seguir navegando mientras se procesa en la barra inferior.`
      : `Se han encolado ${sorted.length} archivos del partido (se suben uno a uno, en el orden de la lista).\nPuedes seguir navegando mientras se procesan en la barra inferior.`);
  });
}
