// src/sports/guideSourcesModal.js
// "Fuentes Guía TV": webs de programación deportiva de donde se sacan los nombres y horas de los
// eventos del día (ver guideSources.js). Se pueden añadir, editar, activar/desactivar, ordenar
// (las primeras mandan si dos guías traen el mismo evento), ajustar la hora y probar.
// Se sincronizan entre dispositivos junto con el resto de fuentes de Eventos.
import { loadEventGuides, saveEventGuides, getEffectiveDateRange } from './eventsSources.js';
import { DEFAULT_GUIDES, normalizeGuides, fetchGuideSource } from './guideSources.js';
import { detectGuideType, GUIDE_TYPE_LABELS } from './guideParsers.js';

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function offsetLabel(off) {
  const n = Number(off) || 0;
  return n === 0 ? 'Hora: automática' : `Hora: ${n > 0 ? '+' : '−'}${Math.abs(n)} h`;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return url; }
}

/** Abre "Fuentes Guía TV". Llama a onSaved(guides) al guardar. */
export async function openGuideSourcesModal({ onSaved, onClosed } = {}) {
  const prevFocus = document.activeElement;
  let guides = await loadEventGuides().catch(() => normalizeGuides(DEFAULT_GUIDES));
  let editingId = null;
  const testResults = new Map(); // id → texto del resultado de "Probar"

  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay sports-config-overlay sports-guide-sources-overlay';
  overlay.innerHTML = `
    <div class="admin-modal-card sports-config-card" role="dialog" aria-label="Fuentes Guía TV">
      <h2 class="sports-config-title">📺 Fuentes Guía TV</h2>
      <p class="sports-config-help">Webs de programación deportiva de donde se leen los <strong>nombres y horas</strong> de los eventos del día para completar los de tus canales. No aportan enlaces. Si dos guías traen el mismo evento manda la que está más arriba. Usa «Hora» si una web sale desplazada.</p>
      <div class="sports-links-config">
        <h3 class="sports-links-config-title" id="guide-form-title">➕ Añadir guía</h3>
        <div class="sports-links-config-form">
          <input type="text" class="sports-config-filter sports-links-name" id="guide-name" data-focusable maxlength="80" placeholder="Nombre (opcional)" />
          <input type="url" class="sports-config-filter sports-links-url" id="guide-url" data-focusable inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://… (web con la programación deportiva)" />
          <span class="sports-guide-offset-ctl">
            <button type="button" class="btn-secondary" id="guide-off-minus" data-focusable aria-label="Restar una hora">−</button>
            <span class="sports-guide-offset" id="guide-off-label">Hora: automática</span>
            <button type="button" class="btn-secondary" id="guide-off-plus" data-focusable aria-label="Sumar una hora">+</button>
          </span>
          <button type="button" class="btn-primary sports-links-add" id="guide-add" data-focusable>➕ Añadir</button>
          <button type="button" class="btn-secondary" id="guide-cancel-edit" data-focusable hidden>Cancelar edición</button>
        </div>
        <p class="sports-links-config-error" id="guide-error" hidden></p>
        <div class="sports-links-config-list" id="guide-list"></div>
      </div>
      <div class="sports-config-actions">
        <button type="button" class="btn-secondary" id="guide-defaults" data-focusable title="Vuelve a la lista inicial de guías">↺ Predeterminadas</button>
        <span class="sports-config-count" id="guide-count"></span>
        <button type="button" class="btn-secondary" id="modal-cancel-btn" data-focusable>Cancelar</button>
        <button type="button" class="btn-primary" id="sports-config-save" data-focusable>Guardar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const listEl = overlay.querySelector('#guide-list');
  const nameEl = overlay.querySelector('#guide-name');
  const urlEl = overlay.querySelector('#guide-url');
  const errEl = overlay.querySelector('#guide-error');
  const addBtn = overlay.querySelector('#guide-add');
  const cancelEditBtn = overlay.querySelector('#guide-cancel-edit');
  const formTitle = overlay.querySelector('#guide-form-title');
  const countEl = overlay.querySelector('#guide-count');
  const offLabel = overlay.querySelector('#guide-off-label');
  let formOffset = 0;
  const showError = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };
  const paintFormOffset = () => { offLabel.textContent = offsetLabel(formOffset); };
  overlay.querySelector('#guide-off-minus').onclick = () => { formOffset = Math.max(-12, formOffset - 1); paintFormOffset(); };
  overlay.querySelector('#guide-off-plus').onclick = () => { formOffset = Math.min(12, formOffset + 1); paintFormOffset(); };

  const close = () => {
    overlay.remove();
    onClosed?.();
    try { prevFocus?.focus?.(); } catch (_) {}
  };
  overlay.querySelector('#modal-cancel-btn').onclick = close;

  const setEditing = (id) => {
    const g = guides.find(x => x.id === id);
    editingId = g ? id : null;
    nameEl.value = g ? g.title : '';
    urlEl.value = g ? g.url : '';
    formOffset = g ? g.offset : 0;
    formTitle.textContent = g ? '✏️ Editar guía' : '➕ Añadir guía';
    addBtn.textContent = g ? '💾 Guardar cambios' : '➕ Añadir';
    cancelEditBtn.hidden = !g;
    paintFormOffset();
    showError('');
    render();
    if (g) nameEl.focus();
  };

  const focusItem = (id, action) => {
    const row = [...listEl.querySelectorAll('.sports-links-config-item')].find(r => r.dataset.id === id);
    const btn = row?.querySelector(`[data-act="${action}"]:not([disabled])`) || row?.querySelector('[data-act]:not([disabled])');
    (btn || urlEl).focus();
  };

  const render = () => {
    const active = guides.filter(g => g.enabled).length;
    countEl.textContent = guides.length ? `${active} de ${guides.length} activas` : '';
    if (!guides.length) {
      listEl.innerHTML = '<p class="sports-config-muted">No hay guías. Añade una o pulsa «Predeterminadas».</p>';
      return;
    }
    listEl.innerHTML = guides.map((g, i) => `
      <div class="sports-links-config-item ${g.id === editingId ? 'is-editing' : ''} ${g.enabled ? '' : 'is-disabled'}" data-id="${esc(g.id)}">
        <span class="sports-links-config-info">
          <span class="sports-links-config-name">${i + 1}. ${esc(g.title)}</span>
          <span class="sports-links-config-url">${esc(hostOf(g.url))} · ${esc(GUIDE_TYPE_LABELS[detectGuideType(g.url)] || '')} · ${esc(offsetLabel(g.offset))}</span>
          ${testResults.has(g.id) ? `<span class="sports-guide-test">${esc(testResults.get(g.id))}</span>` : ''}
        </span>
        <span class="sports-links-config-btns">
          <button type="button" class="btn-secondary" data-focusable data-act="toggle" aria-pressed="${g.enabled}">${g.enabled ? '✅ Activa' : '⛔ Desactivada'}</button>
          <button type="button" class="btn-secondary" data-focusable data-act="test" aria-label="Probar ${esc(g.title)}">🔎 Probar</button>
          <button type="button" class="btn-secondary sports-links-move" data-focusable data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Subir ${esc(g.title)}">▲</button>
          <button type="button" class="btn-secondary sports-links-move" data-focusable data-act="down" ${i === guides.length - 1 ? 'disabled' : ''} aria-label="Bajar ${esc(g.title)}">▼</button>
          <button type="button" class="btn-secondary sports-links-edit" data-focusable data-act="edit" aria-label="Editar ${esc(g.title)}">✏️ Editar</button>
          <button type="button" class="btn-secondary sports-links-del" data-focusable data-act="del" aria-label="Quitar ${esc(g.title)}">🗑️ Quitar</button>
        </span>
      </div>`).join('');
    listEl.querySelectorAll('.sports-links-config-item').forEach(row => {
      const id = row.dataset.id;
      row.querySelectorAll('[data-act]').forEach(btn => {
        btn.onclick = () => onAction(id, btn.dataset.act);
      });
    });
  };

  const onAction = async (id, act) => {
    const i = guides.findIndex(g => g.id === id);
    if (i < 0) return;
    if (act === 'up' || act === 'down') {
      const j = act === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= guides.length) return;
      const next = [...guides];
      [next[i], next[j]] = [next[j], next[i]];
      guides = next;
      render();
      focusItem(id, act);
    } else if (act === 'toggle') {
      guides = guides.map(g => (g.id === id ? { ...g, enabled: !g.enabled } : g));
      render();
      focusItem(id, 'toggle');
    } else if (act === 'edit') {
      setEditing(id);
    } else if (act === 'del') {
      guides = guides.filter(g => g.id !== id);
      testResults.delete(id);
      if (editingId === id) setEditing(null); else render();
      const target = guides[Math.min(i, guides.length - 1)];
      if (target) focusItem(target.id, 'del'); else urlEl.focus();
    } else if (act === 'test') {
      testResults.set(id, '⏳ Leyendo la web…');
      render();
      focusItem(id, 'test');
      try {
        const { events, total } = await fetchGuideSource(guides[i], getEffectiveDateRange());
        const sample = events.slice(0, 2).map(ev => `${ev.time} ${ev.title}`).join(' · ');
        testResults.set(id, events.length
          ? `✓ ${events.length} eventos para hoy (${total} en la web)${sample ? ` · ${sample}` : ''}`
          : (total ? `⚠️ La web trae ${total} eventos, pero ninguno de hoy (revisa la hora)` : '⚠️ No se ha encontrado ningún evento en esta web'));
      } catch (err) {
        testResults.set(id, `⚠️ ${err?.message || err}`);
      }
      if (!overlay.isConnected) return;
      render();
      focusItem(id, 'test');
    }
  };

  /** Añade o guarda la edición. Devuelve false si hay un error. */
  const commitForm = () => {
    const [clean] = normalizeGuides([{ url: urlEl.value }]);
    const url = clean?.url;
    if (!url) { showError('Escribe una URL válida (por ejemplo https://www.futbolenlatv.es/deporte).'); urlEl.focus(); return false; }
    if (guides.some(g => g.url === url && g.id !== editingId)) { showError('Esa web ya está en la lista.'); urlEl.focus(); return false; }
    showError('');
    const title = (nameEl.value || '').trim() || hostOf(url);
    if (editingId) {
      const id = editingId;
      guides = normalizeGuides(guides.map(g => (g.id === id ? { ...g, title, url, offset: formOffset } : g)));
      testResults.delete(id);
      setEditing(null);
      focusItem(id, 'edit');
    } else {
      guides = normalizeGuides([...guides, { id: `gd_${Date.now().toString(36)}`, title, url, enabled: true, offset: formOffset }]);
      nameEl.value = '';
      urlEl.value = '';
      formOffset = 0;
      paintFormOffset();
      render();
      nameEl.focus();
    }
    return true;
  };

  addBtn.onclick = commitForm;
  cancelEditBtn.onclick = () => { const id = editingId; setEditing(null); if (id) focusItem(id, 'edit'); };
  urlEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitForm(); } });

  overlay.querySelector('#guide-defaults').onclick = () => {
    if (!window.confirm('¿Volver a la lista inicial de guías? Se quitarán las que hayas añadido.')) return;
    guides = normalizeGuides(DEFAULT_GUIDES);
    testResults.clear();
    setEditing(null);
  };

  overlay.querySelector('#sports-config-save').onclick = async () => {
    // Una URL escrita (o una edición) sin pulsar el botón también se guarda
    if ((urlEl.value || '').trim() && !commitForm()) return;
    const saveBtn = overlay.querySelector('#sports-config-save');
    saveBtn.disabled = true;
    try {
      const saved = await saveEventGuides(guides);
      overlay.remove();
      try { prevFocus?.focus?.(); } catch (_) {}
      onSaved?.(saved);
    } catch (err) {
      saveBtn.disabled = false;
      showError('No se pudieron guardar las guías: ' + (err?.message || err));
    }
  };

  render();
  setTimeout(() => (listEl.querySelector('[data-act="toggle"]') || urlEl).focus(), 60);
}
