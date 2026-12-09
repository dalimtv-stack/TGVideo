// src/ui/urlUpload.js
// Panel "Subir desde URL" dentro de Administración › Subir archivos.
// Admite el enlace directo a un archivo de vídeo de cualquier servidor (no Jellyfin): detecta
// tamaño y nombre y abre el mismo formulario de subida que un archivo local. El vídeo se lee del
// servidor por bloques y va directo al canal, sin guardarse en este equipo.
import { resolveDirectUrl } from '../upload/urlSource.js';
import { formatBytes, waitForElement, decorateRemoteForm } from './jellyfinUpload.js';

const LAST_URL_KEY = 'tgvideo_direct_url_last';

/**
 * @param {object} opts
 * @param {HTMLElement} opts.workspace
 * @param {(args:{file:any})=>Promise<void>} opts.openForm  abre el formulario de subida con el archivo
 * @param {(file:any)=>Promise<void>} [opts.beforeForm]    p. ej. preguntar el tipo de cuenta de Telegram
 */
export function showUrlUploadPanel({ workspace, openForm, beforeForm = null }) {
  if (!workspace) return;
  workspace.innerHTML = `
    <div class="admin-upload-form url-upload-panel">
      <div style="background:rgba(59,130,246,0.12);padding:0.9rem 1.2rem;border-radius:8px;border:1px solid rgba(59,130,246,0.35);">
        <strong style="color:#93c5fd;font-size:1.05rem;">Subir desde URL</strong>
        <div style="color:#aaa;font-size:0.85rem;margin-top:0.3rem;">
          Pega el enlace directo al archivo de vídeo (por ejemplo <code>https://servidor/pelicula.mkv</code>).
          El servidor debe permitir descargas parciales e indicar el tamaño; en la web, además, permitir CORS.
          Las páginas que solo muestran el vídeo (YouTube, Mega, la página de compartir de Drive…) no sirven.
          El vídeo pasa del servidor a Telegram por bloques: no se guarda en este equipo.
        </div>
      </div>
      <div class="admin-field-group">
        <label for="url-direct">Enlace del archivo:</label>
        <input type="url" class="admin-input" data-focusable id="url-direct" placeholder="https://servidor/carpeta/Pelicula (2020) [1080p].mkv" autocomplete="off" />
      </div>
      <p id="url-status" role="status" style="color:#aaa;min-height:1.2em;margin:0.5rem 0;overflow-wrap:anywhere;"></p>
      <div style="display:flex;gap:1rem;justify-content:flex-end;">
        <button class="btn-primary" data-focusable id="url-analyze" style="font-size:1rem;padding:0.6rem 1.6rem;">Analizar enlace</button>
      </div>
    </div>
  `;
  const urlInput = workspace.querySelector('#url-direct');
  const status = workspace.querySelector('#url-status');
  const btn = workspace.querySelector('#url-analyze');
  try { urlInput.value = sessionStorage.getItem(LAST_URL_KEY) || ''; } catch (_) {}
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); btn.click(); } });
  setTimeout(() => { urlInput.focus(); urlInput.select?.(); }, 50);

  const setStatus = (msg, isError = false) => {
    status.textContent = msg;
    status.style.color = isError ? '#fca5a5' : '#aaa';
  };

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    setStatus('Comprobando el enlace…');
    try {
      const { file, info } = await resolveDirectUrl(urlInput.value);
      // Solo durante la sesión: algunos enlaces llevan tokens que no conviene guardar
      try { sessionStorage.setItem(LAST_URL_KEY, urlInput.value.trim()); } catch (_) {}
      setStatus(`Encontrado: ${file.name} · ${formatBytes(file.size)}`);
      if (typeof beforeForm === 'function') await beforeForm(file);
      const formDone = Promise.resolve(openForm({ file }));
      await waitForElement(workspace, '#meta-final-filename', formDone);
      decorateRemoteForm({
        workspace,
        originText: `Origen: URL (${info.host || 'servidor externo'})`,
        backLabel: 'Otro enlace',
        onBack: () => showUrlUploadPanel({ workspace, openForm, beforeForm }),
      });
      await formDone;
    } catch (err) {
      console.warn('[urlUpload] Error analizando enlace:', err);
      setStatus(err?.message || String(err), true);
      btn.disabled = false;
      urlInput.focus();
    }
  });
}
