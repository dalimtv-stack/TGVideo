// src/sports/eventsConfigModal.js
// "Fuentes Telegram": modal para elegir de qué canales, grupos o temas de Telegram se leen los Eventos del día.
// Los eventos se sincronizan hacia el canal central "Eventos::Deportes::tgstorage".
// Las URLs personalizadas tienen su propio modal ("Fuentes URL", ver urlSourcesModal.js); al guardar aquí
// se conservan tal cual.
import { Api } from 'telegram';
import { loadEventSources, saveEventSources, sourceKey, EVENTS_STORAGE_CHANNEL_TITLE } from './eventsSources.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function listDialogs(client) {
  const out = [];
  const seen = new Set();
  const take = async (d) => {
    if (!d || !(d.isChannel || d.isGroup)) return;
    const title = d.title || d.entity?.title || '';
    if (title === EVENTS_STORAGE_CHANNEL_TITLE) return;
    const id = String(d.id);
    if (seen.has(id)) return;
    seen.add(id);
    let topics = [];
    if (d.entity?.forum) {
      try {
        const res = await client.invoke(new Api.channels.GetForumTopics({
          channel: d.entity, offsetDate: 0, offsetId: 0, offsetTopic: 0, limit: 100,
        }));
        topics = (res.topics || []).filter(t => t?.id).map(t => ({ id: t.id, title: t.title || `Tema #${t.id}` }));
      } catch (e) {
        console.warn('[eventos] No se pudieron leer los temas de', title, e);
      }
    }
    out.push({
      id,
      title: title || `Chat ${id}`,
      accessHash: d.entity?.accessHash != null ? String(d.entity.accessHash) : '',
      isChannel: Boolean(d.isChannel),
      isGroup: Boolean(d.isGroup),
      topics,
    });
  };
  // Sin límite: se recorren todos los diálogos (principales, archivados y carpeta 1)
  for (const params of [{}, { archived: true }, { folder: 1 }]) {
    try {
      for await (const d of client.iterDialogs(params)) await take(d);
    } catch (e) {
      console.warn('[eventos] Error leyendo diálogos', params, e);
    }
  }
  return out.sort((a, b) => a.title.localeCompare(b.title, 'es'));
}

/** Abre "Fuentes Telegram". Llama a onSaved(lista) al guardar. */
export async function openTelegramSourcesModal({ tg, onSaved, onClosed } = {}) {
  const client = tg?.getClient?.() || tg?.client;
  const prevFocus = document.activeElement;
  const selected = new Map((await loadEventSources()).map(s => [sourceKey(s), s]));

  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay sports-config-overlay';
  overlay.innerHTML = `
    <div class="admin-modal-card sports-config-card" role="dialog" aria-label="Fuentes Telegram">
      <h2 class="sports-config-title">📡 Fuentes Telegram</h2>
      <div class="sports-config-storage-box">
        <span class="sports-config-storage-tag">📁 Canal central</span>
        <strong>${esc(EVENTS_STORAGE_CHANNEL_TITLE)}</strong>
        <p>Los eventos de las fuentes seleccionadas se copian automáticamente aquí sin duplicarse. Cualquier evento manual que añadas en este canal también se mostrará en la agenda.</p>
      </div>
      <h3 class="sports-links-config-title">📡 Canales y grupos de Telegram</h3>
      <input type="text" class="sports-config-filter" id="sports-config-filter" data-focusable placeholder="🔍 Filtrar fuentes por nombre…" />
      <div class="sports-config-list" id="sports-config-list"><p class="sports-config-muted">Cargando canales y grupos de Telegram…</p></div>
      <div class="sports-config-actions">
        <span class="sports-config-count" id="sports-config-count"></span>
        <button type="button" class="btn-secondary" id="modal-cancel-btn" data-focusable>Cancelar</button>
        <button type="button" class="btn-primary" id="sports-config-save" data-focusable>Guardar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const listEl = overlay.querySelector('#sports-config-list');
  const filterEl = overlay.querySelector('#sports-config-filter');
  const countEl = overlay.querySelector('#sports-config-count');
  let totalLabel = '';
  const updateCount = () => { countEl.textContent = `${selected.size} seleccionadas${totalLabel}`; };
  updateCount();

  const close = () => {
    overlay.remove();
    onClosed?.();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  overlay.querySelector('#modal-cancel-btn').onclick = close;
  overlay.querySelector('#sports-config-save').onclick = async () => {
    // Sin pasar URLs: saveEventSources conserva las URLs personalizadas guardadas
    const saved = await saveEventSources([...selected.values()]);
    overlay.remove();
    onSaved?.(saved);
  };

  if (!client) {
    listEl.innerHTML = '<p class="sports-config-error">Cliente de Telegram no disponible en esta sesión.</p>';
    return;
  }

  let dialogs = [];
  try {
    dialogs = await listDialogs(client);
  } catch (e) {
    listEl.innerHTML = `<p class="sports-config-error">Error leyendo Telegram: ${esc(e?.message || e)}</p>`;
    return;
  }
  if (!overlay.isConnected) return;

  const entries = [];
  for (const d of dialogs) {
    entries.push({ src: { id: d.id, title: d.title, accessHash: d.accessHash, isChannel: d.isChannel, isGroup: d.isGroup }, label: d.title, kind: d.isChannel ? 'Canal' : 'Grupo', nested: false });
    for (const t of d.topics) {
      entries.push({ src: { id: d.id, title: d.title, accessHash: d.accessHash, isChannel: d.isChannel, isGroup: d.isGroup, topicId: t.id, topicTitle: t.title }, label: t.title, kind: 'Tema', nested: true });
    }
  }

  const render = () => {
    const q = (filterEl.value || '').trim().toLowerCase();
    const visible = entries.filter(e => !q || e.label.toLowerCase().includes(q) || e.src.title.toLowerCase().includes(q));
    if (!visible.length) {
      listEl.innerHTML = '<p class="sports-config-muted">No hay resultados.</p>';
      countEl.textContent = `${selected.size} seleccionadas · 0 de ${entries.length}`;
      return;
    }
    // Se muestran TODAS las fuentes (antes se cortaba en 400 y solo el buscador encontraba el resto)
    listEl.innerHTML = visible.map(e => {
      const key = sourceKey(e.src);
      const on = selected.has(key);
      return `<button type="button" class="sports-config-item ${on ? 'is-on' : ''} ${e.nested ? 'is-nested' : ''}" data-focusable data-key="${esc(key)}" role="checkbox" aria-checked="${on}">
        <span class="sports-config-check" aria-hidden="true">${on ? '☑' : '☐'}</span>
        <span class="sports-config-name">${e.nested ? '# ' : ''}${esc(e.label)}</span>
        <span class="sports-config-kind">${e.kind}</span>
      </button>`;
    }).join('');
    totalLabel = q ? ` · ${visible.length} de ${entries.length}` : ` · ${entries.length} fuentes`;
    updateCount();
    listEl.querySelectorAll('.sports-config-item').forEach(btn => {
      btn.onclick = () => {
        const key = btn.dataset.key;
        const entry = entries.find(e => sourceKey(e.src) === key);
        if (!entry) return;
        if (selected.has(key)) selected.delete(key);
        else selected.set(key, entry.src);
        const on = selected.has(key);
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-checked', String(on));
        btn.querySelector('.sports-config-check').textContent = on ? '☑' : '☐';
        updateCount();
      };
    });
  };

  let t = null;
  filterEl.addEventListener('input', () => { clearTimeout(t); t = setTimeout(render, 150); });
  render();
  setTimeout(() => (listEl.querySelector('.sports-config-item') || filterEl).focus(), 60);
}

/** Nombre anterior (compatibilidad con otros módulos). */
export const openEventsConfigModal = openTelegramSourcesModal;
export { openUrlSourcesModal } from './urlSourcesModal.js';
