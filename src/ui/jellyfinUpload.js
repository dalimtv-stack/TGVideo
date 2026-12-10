// src/ui/jellyfinUpload.js
// Panel "Subir desde Jellyfin" dentro de Administración › Subir archivos.
// Pide el enlace del elemento de Jellyfin, detecta tamaño y datos, y abre el mismo formulario
// de subida que un archivo local. El vídeo se lee del servidor por bloques y va directo al canal.
import { resolveJellyfinItem, parseJellyfinUrl, getSavedJellyfinKey, saveJellyfinKey } from '../upload/jellyfinSource.js';

const LAST_URL_KEY = 'tgvideo_jellyfin_last_base';

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 0 : 2)} ${units[i]}`;
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.workspace
 * @param {(args:{file:any})=>Promise<void>} opts.openForm  abre el formulario de subida con el archivo
 * @param {(file:any)=>Promise<void>} [opts.beforeForm]    p. ej. preguntar el tipo de cuenta de Telegram
 */
export function showJellyfinUploadPanel({ workspace, openForm, beforeForm = null }) {
  if (!workspace) return;
  let lastBase = '';
  try { lastBase = localStorage.getItem(LAST_URL_KEY) || ''; } catch (_) {}
  workspace.innerHTML = `
    <div class="admin-upload-form jellyfin-upload-panel">
      <div style="background:rgba(170,92,195,0.12);padding:0.9rem 1.2rem;border-radius:8px;border:1px solid rgba(170,92,195,0.35);">
        <strong style="color:#d8a8ff;font-size:1.05rem;">Subir desde Jellyfin</strong>
        <div style="color:#aaa;font-size:0.85rem;margin-top:0.3rem;">
          Pega el enlace de la película o del episodio (la dirección de su ficha en Jellyfin o el enlace de descarga).
          El vídeo pasa del servidor a Telegram por bloques: no se guarda en este equipo.
        </div>
      </div>
      <div class="admin-field-group">
        <label for="jf-url">Enlace de Jellyfin:</label>
        <input type="url" class="admin-input" data-focusable id="jf-url" placeholder="https://mi-jellyfin/web/#/details?id=…" autocomplete="off" />
      </div>
      <div class="admin-field-group" id="jf-key-group">
        <label for="jf-key">Clave API de Jellyfin <span style="color:#888;font-weight:normal;">(Panel de control › Claves API; no hace falta si el enlace ya la incluye)</span>:</label>
        <input type="password" class="admin-input" data-focusable id="jf-key" placeholder="Clave API" autocomplete="off" />
        <label style="display:flex;align-items:center;gap:0.5rem;margin-top:0.5rem;font-weight:normal;color:#ccc;">
          <input type="checkbox" data-focusable id="jf-remember" checked /> Recordar la clave en este dispositivo
        </label>
      </div>
      <p id="jf-status" role="status" style="color:#aaa;min-height:1.2em;margin:0.5rem 0;"></p>
      <div style="display:flex;gap:1rem;justify-content:flex-end;">
        <button class="btn-primary" data-focusable id="jf-analyze" style="font-size:1rem;padding:0.6rem 1.6rem;">Analizar enlace</button>
      </div>
    </div>
  `;
  const urlInput = workspace.querySelector('#jf-url');
  const keyInput = workspace.querySelector('#jf-key');
  const remember = workspace.querySelector('#jf-remember');
  const status = workspace.querySelector('#jf-status');
  const btn = workspace.querySelector('#jf-analyze');

  // La clave rellenada automáticamente se marca para poder sustituirla si se pega un enlace de otro
  // servidor; lo que escribe el usuario a mano nunca se pisa.
  let autoFilledKey = '';
  const setAutoKey = (value) => {
    keyInput.value = value;
    autoFilledKey = value;
  };
  const fillSavedKey = () => {
    let parsed;
    try { parsed = parseJellyfinUrl(urlInput.value); } catch (_) { return; }
    const { baseUrl, apiKey } = parsed;
    const typedByUser = keyInput.value && keyInput.value !== autoFilledKey;
    if (apiKey) {
      keyInput.placeholder = 'Incluida en el enlace';
      if (!typedByUser) setAutoKey('');
      setStatus('El enlace ya incluye la clave API; se recordará para este servidor.');
      return;
    }
    keyInput.placeholder = 'Clave API';
    const saved = getSavedJellyfinKey(baseUrl);
    if (typedByUser) return;
    setAutoKey(saved || '');
    setStatus(saved ? 'Usando la clave API guardada en este dispositivo para este servidor.' : 'No hay clave guardada para este servidor: escríbela una vez y quedará recordada.');
  };
  if (lastBase) {
    const saved = getSavedJellyfinKey(lastBase);
    if (saved) setAutoKey(saved);
  }
  urlInput.addEventListener('input', fillSavedKey);
  urlInput.addEventListener('change', fillSavedKey);
  urlInput.addEventListener('paste', () => setTimeout(fillSavedKey, 0));
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); btn.click(); } });
  keyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); btn.click(); } });
  setTimeout(() => urlInput.focus(), 50);

  const setStatus = (msg, isError = false) => {
    status.textContent = msg;
    status.style.color = isError ? '#fca5a5' : '#aaa';
  };

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    setStatus('Consultando Jellyfin…');
    try {
      const { file, info } = await resolveJellyfinItem(urlInput.value, keyInput.value.trim(), {
        // Se guarda en cuanto Jellyfin acepta la clave, venga escrita o dentro del enlace
        onKeyAccepted: (baseUrl, apiKey) => {
          try { localStorage.setItem(LAST_URL_KEY, baseUrl); } catch (_) {}
          if (remember.checked && apiKey) saveJellyfinKey(baseUrl, apiKey);
        },
      });
      setStatus(`Encontrado: ${file.name} · ${formatBytes(file.size)}`);
      if (typeof beforeForm === 'function') await beforeForm(file);
      // El formulario se pinta al momento y luego carga los canales: rellenar en cuanto exista
      const formDone = Promise.resolve(openForm({ file }));
      await waitForElement(workspace, '#meta-final-filename', formDone);
      decorateRemoteForm({
        workspace,
        originText: `Origen: Jellyfin (${info.baseUrl})`,
        backLabel: 'Otro enlace de Jellyfin',
        onBack: () => showJellyfinUploadPanel({ workspace, openForm, beforeForm }),
      });
      prefillForm(info);
      await formDone;
    } catch (err) {
      console.warn('[jellyfin] Error analizando enlace:', err);
      setStatus(err?.message || String(err), true);
      if (err?.needsKey) keyInput.focus();
      btn.disabled = false;
    }
  });
}

export function waitForElement(root, selector, donePromise, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let finished = false;
    donePromise.finally(() => { finished = true; });
    const tick = () => {
      if (root.querySelector(selector) || finished || Date.now() - started > timeoutMs) return resolve();
      setTimeout(tick, 50);
    };
    tick();
  });
}

/** Indica el origen en el formulario y cambia "Cambiar selección" por "Otro enlace…". Lo usa también urlUpload.js. */
export function decorateRemoteForm({ workspace, originText, backLabel, onBack }) {
  const header = workspace.querySelector('.admin-upload-form > div');
  if (header && !workspace.querySelector('#jf-origin-note')) {
    const note = document.createElement('div');
    note.id = 'jf-origin-note';
    note.style.cssText = 'color:#d8a8ff;font-size:0.82rem;margin-top:0.25rem;width:100%;overflow-wrap:anywhere;';
    note.textContent = `${originText} · se transmite directamente a Telegram sin guardarse en este equipo`;
    header.appendChild(note);
  }
  const change = workspace.querySelector('#btn-change-file');
  if (change) {
    const clone = change.cloneNode(true);
    clone.textContent = backLabel;
    change.replaceWith(clone);
    clone.addEventListener('click', onBack);
  }
}

function setValue(id, value) {
  const el = document.getElementById(id);
  if (el && value !== undefined && value !== null && value !== '') el.value = value;
  return el;
}

/** Rellena el formulario con lo que ya sabe Jellyfin y elige el resultado de TMDB correcto. */
function prefillForm(info) {
  const isEpisode = info.type === 'Episode';
  const typeSelect = document.getElementById('upload-tmdb-type');
  if (typeSelect) {
    const wanted = isEpisode ? 'tv' : 'movie';
    if (typeSelect.value !== wanted) {
      typeSelect.value = wanted;
      typeSelect.dispatchEvent(new Event('change'));
    }
  }
  if (isEpisode) {
    if (info.season || info.episode) setValue('meta-episode', `T${info.season || 1}·E${String(info.episode || 1).padStart(2, '0')}`);
    setValue('meta-section', info.seriesName);
    const grp = document.getElementById('group-meta-episodetitle');
    if (grp) grp.style.display = '';
    setValue('meta-episodetitle', info.name);
  }
  const synopsis = document.getElementById('meta-synopsis');
  if (synopsis && !synopsis.value && info.overview) synopsis.value = info.overview;
  const rating = document.getElementById('meta-rating');
  if (rating && !rating.value && info.rating) rating.value = Number(info.rating).toFixed(1);

  if (!info.tmdbId) return;
  setValue('meta-tmdb-id', info.tmdbId);
  const query = document.getElementById('upload-tmdb-query');
  const searchBtn = document.getElementById('btn-run-tmdb-search');
  if (!query || !searchBtn) return;

  // Busca por ID de TMDB y elige el resultado en cuanto aparezca (la búsqueda inicial por nombre
  // puede terminar después, por eso se vigila un rato y se repite una vez si hace falta).
  const target = String(info.tmdbId);
  let picked = false;
  let retried = false;
  const started = Date.now();
  const runSearch = () => { query.value = target; searchBtn.click(); };
  setTimeout(runSearch, 600);
  const timer = setInterval(() => {
    if (picked || !document.body.contains(query)) { clearInterval(timer); return; }
    const match = document.querySelector(`#upload-tmdb-results .tmdb-search-item[data-id="${CSS.escape(target)}"]`);
    if (match) {
      picked = true;
      clearInterval(timer);
      match.click();
      return;
    }
    const elapsed = Date.now() - started;
    if (!retried && elapsed > 6000) { retried = true; runSearch(); }
    if (elapsed > 15000) clearInterval(timer);
  }, 300);
}
