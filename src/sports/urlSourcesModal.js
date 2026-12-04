// src/sports/urlSourcesModal.js
// "Fuentes URL": URLs personalizadas de Deportes (webs, directos .m3u8/.mp4, listas JSON/M3U).
// Cada URL aparece como tarjeta en Deportes, en todas las skins y dispositivos (se sincronizan).
// Se pueden añadir, editar (nombre y URL), ordenar (▲ ▼, el orden es el de las tarjetas) y quitar.
// Las fuentes de Telegram se configuran aparte (eventsConfigModal.js) y aquí no se tocan.
import { loadEventLinks, saveEventLinks, normalizeLinks, normalizeLinkUrl } from './eventsSources.js';
import { linkHost } from './customLinks.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Abre "Fuentes URL". Llama a onSaved(links) al guardar. */
export async function openUrlSourcesModal({ onSaved, onClosed } = {}) {
  const prevFocus = document.activeElement;
  let links = await loadEventLinks().catch(() => []);
  let editingId = null;

  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay sports-config-overlay sports-url-sources-overlay';
  overlay.innerHTML = `
    <div class="admin-modal-card sports-config-card" role="dialog" aria-label="Fuentes URL">
      <h2 class="sports-config-title">🔗 Fuentes URL</h2>
      <p class="sports-config-help">Cada URL aparece como una tarjeta en Deportes, en todas las skins y dispositivos, en el orden de esta lista. Puede ser una web, un directo (.m3u8/.mp4) o una lista de canales/eventos en JSON o M3U.</p>
      <div class="sports-links-config">
        <h3 class="sports-links-config-title" id="sports-link-form-title">➕ Añadir URL</h3>
        <div class="sports-links-config-form">
          <input type="text" class="sports-config-filter sports-links-name" id="sports-link-name" data-focusable maxlength="80" placeholder="Nombre (opcional)" />
          <input type="url" class="sports-config-filter sports-links-url" id="sports-link-url" data-focusable inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://… (web, directo, lista .json o .m3u)" />
          <button type="button" class="btn-primary sports-links-add" id="sports-link-add" data-focusable>➕ Añadir</button>
          <button type="button" class="btn-secondary" id="sports-link-cancel-edit" data-focusable hidden>Cancelar edición</button>
        </div>
        <p class="sports-links-config-error" id="sports-link-error" hidden></p>
        <div class="sports-links-config-list" id="sports-link-list"></div>
      </div>
      <div class="sports-config-actions">
        <span class="sports-config-count" id="sports-link-count"></span>
        <button type="button" class="btn-secondary" id="modal-cancel-btn" data-focusable>Cancelar</button>
        <button type="button" class="btn-primary" id="sports-config-save" data-focusable>Guardar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const listEl = overlay.querySelector('#sports-link-list');
  const nameEl = overlay.querySelector('#sports-link-name');
  const urlEl = overlay.querySelector('#sports-link-url');
  const errEl = overlay.querySelector('#sports-link-error');
  const addBtn = overlay.querySelector('#sports-link-add');
  const cancelEditBtn = overlay.querySelector('#sports-link-cancel-edit');
  const formTitle = overlay.querySelector('#sports-link-form-title');
  const countEl = overlay.querySelector('#sports-link-count');
  const showError = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };

  const close = () => {
    overlay.remove();
    onClosed?.();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  overlay.querySelector('#modal-cancel-btn').onclick = close;

  const setEditing = (id) => {
    editingId = id;
    const l = links.find(x => x.id === id);
    if (l) {
      nameEl.value = l.title;
      urlEl.value = l.url;
      formTitle.textContent = '✏️ Editar URL';
      addBtn.textContent = '💾 Guardar cambios';
      cancelEditBtn.hidden = false;
      nameEl.focus();
    } else {
      editingId = null;
      nameEl.value = '';
      urlEl.value = '';
      formTitle.textContent = '➕ Añadir URL';
      addBtn.textContent = '➕ Añadir';
      cancelEditBtn.hidden = true;
    }
    showError('');
    render();
  };

  const focusItem = (id, action) => {
    const row = [...listEl.querySelectorAll('.sports-links-config-item')].find(r => r.dataset.id === id);
    const btn = row?.querySelector(`[data-act="${action}"]:not([disabled])`) || row?.querySelector('[data-act]:not([disabled])');
    (btn || urlEl).focus();
  };

  const render = () => {
    countEl.textContent = links.length ? `${links.length} ${links.length === 1 ? 'URL' : 'URLs'}` : '';
    if (!links.length) {
      listEl.innerHTML = '<p class="sports-config-muted">Aún no has añadido ninguna URL.</p>';
      return;
    }
    listEl.innerHTML = links.map((l, i) => `
      <div class="sports-links-config-item ${l.id === editingId ? 'is-editing' : ''}" data-id="${esc(l.id)}">
        <span class="sports-links-config-info">
          <span class="sports-links-config-name">${i + 1}. ${esc(l.title)}</span>
          <span class="sports-links-config-url">${esc(l.url)}</span>
        </span>
        <span class="sports-links-config-btns">
          <button type="button" class="btn-secondary sports-links-move" data-focusable data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Subir ${esc(l.title)}">▲</button>
          <button type="button" class="btn-secondary sports-links-move" data-focusable data-act="down" ${i === links.length - 1 ? 'disabled' : ''} aria-label="Bajar ${esc(l.title)}">▼</button>
          <button type="button" class="btn-secondary sports-links-edit" data-focusable data-act="edit" aria-label="Editar ${esc(l.title)}">✏️ Editar</button>
          <button type="button" class="btn-secondary sports-links-del" data-focusable data-act="del" aria-label="Quitar ${esc(l.title)}">🗑️ Quitar</button>
        </span>
      </div>`).join('');
    listEl.querySelectorAll('.sports-links-config-item').forEach(row => {
      const id = row.dataset.id;
      row.querySelectorAll('[data-act]').forEach(btn => {
        btn.onclick = () => {
          const i = links.findIndex(l => l.id === id);
          if (i < 0) return;
          const act = btn.dataset.act;
          if (act === 'up' || act === 'down') {
            const j = act === 'up' ? i - 1 : i + 1;
            if (j < 0 || j >= links.length) return;
            const next = [...links];
            [next[i], next[j]] = [next[j], next[i]];
            links = next;
            render();
            focusItem(id, act);
          } else if (act === 'edit') {
            setEditing(id);
          } else if (act === 'del') {
            links = links.filter(l => l.id !== id);
            if (editingId === id) setEditing(null); else render();
            const target = links[Math.min(i, links.length - 1)];
            if (target) focusItem(target.id, 'del'); else urlEl.focus();
          }
        };
      });
    });
  };

  /** Añade o guarda la edición. Devuelve false si hay un error. */
  const commitForm = () => {
    const url = normalizeLinkUrl(urlEl.value);
    if (!url) { showError('Escribe una URL válida (por ejemplo https://web.com/directo).'); urlEl.focus(); return false; }
    if (links.some(l => l.url === url && l.id !== editingId)) { showError('Esa URL ya está en la lista.'); urlEl.focus(); return false; }
    showError('');
    const title = (nameEl.value || '').trim() || linkHost(url);
    if (editingId) {
      const id = editingId;
      links = normalizeLinks(links.map(l => (l.id === id ? { ...l, title, url } : l)));
      setEditing(null);
      focusItem(id, 'edit');
    } else {
      links = normalizeLinks([...links, { id: `lnk_${Date.now().toString(36)}`, title, url, added_at: Date.now() }]);
      nameEl.value = '';
      urlEl.value = '';
      render();
      nameEl.focus();
    }
    return true;
  };

  addBtn.onclick = commitForm;
  cancelEditBtn.onclick = () => { const id = editingId; setEditing(null); if (id) focusItem(id, 'edit'); };
  urlEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitForm(); } });

  overlay.querySelector('#sports-config-save').onclick = async () => {
    // Una URL escrita (o una edición) sin pulsar el botón también se guarda
    if ((urlEl.value || '').trim() && !commitForm()) return;
    const saveBtn = overlay.querySelector('#sports-config-save');
    saveBtn.disabled = true;
    try {
      const saved = await saveEventLinks(links);
      overlay.remove();
      try { prevFocus?.focus?.(); } catch (_) {}
      onSaved?.(saved);
    } catch (err) {
      saveBtn.disabled = false;
      showError('No se pudieron guardar las URLs: ' + (err?.message || err));
    }
  };

  render();
  setTimeout(() => (listEl.querySelector('[data-act="edit"]') || urlEl).focus(), 60);
}
