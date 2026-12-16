// src/ui/libraryEditModal.js
// Ventana «Nombre y colecciones» (botón ✎ de la ficha y de las colecciones propias).
//  - Cambiar el nombre que se muestra de una película, serie o colección, o volver al original.
//  - Películas y series: marcar en qué colecciones propias está (varias a la vez) o crear una nueva.
//  - Colección propia: renombrarla, ordenar o quitar títulos, elegir su cartel, añadir títulos de la
//    biblioteca y borrarla.
// Todo se guarda al momento y se sincroniza (libraryCustom.js). Al cerrar, onChanged() rehace la
// biblioteca si algo cambió. Navegable con mando: solo botones e inputs, sin <select>.
import { modal } from './settings.js';
import { attachSpatialNav } from './spatialNav.js';
import {
  getCustomName, setCustomName, originalTitleName, shownTitleName,
  listCustomCollections, isInCustomCollection, createCustomCollection, addToCustomCollection,
  removeFromCustomCollection, canJoinCustomCollection, getCustomCollection, resolveCustomCollection,
  renameCustomCollection, deleteCustomCollection, removeMemberByKey, moveCollectionMember,
  setCollectionPoster, titleKeys,
} from '../library/libraryCustom.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const yearOf = (t) => String(t?.metadata?.date || t?.metadata?.release_date || t?.metadata?.first_air_date || t?.yearHint || '').slice(0, 4);
const kindLabel = (t) => t?.tipo === 'serie' ? 'Serie' : t?.isSaga ? 'Colección' : 'Película';

const SECTION = 'display:flex;flex-direction:column;gap:0.5rem;padding:0.75rem 0;border-top:1px solid rgba(255,255,255,0.1);';
const ROW = 'display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;';
const SMALL = 'font-size:0.85rem;padding:0.35rem 0.7rem;';

/**
 * @param {object} opts
 * @param {object} opts.title              título de la ficha (película, serie, saga o colección propia)
 * @param {() => object[]} opts.getTitles  títulos de la biblioteca
 * @param {(info:{deleted?:boolean}) => void} [opts.onChanged]  al cerrar, si algo cambió
 */
export function showLibraryEditModal({ title, getTitles, onChanged = null }) {
  if (!title) return;
  const isCustom = Boolean(title.isCustomCollection);
  const colId = isCustom ? title.customCollectionId : null;
  let dirty = false;
  let deleted = false;
  let addQuery = '';

  const heading = isCustom ? 'Editar colección propia' : 'Nombre y colecciones';
  const { overlay, close } = modal(heading, '<div class="colpick libedit" id="libedit"></div>', esc(shownTitleName(title)), () => {
    if (dirty) { try { onChanged?.({ deleted }); } catch (e) { console.warn('[libraryEdit] Error al refrescar', e); } }
  });
  const root = overlay.querySelector('#libedit');
  attachSpatialNav(root);

  const say = (text, isError = false) => {
    const el = root.querySelector('#libedit-msg');
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? '#fca5a5' : '#86efac';
  };

  // Ejecuta una acción, vuelve a pintar y deja el foco en el control indicado
  async function act(fn, okText, focusSel) {
    root.querySelectorAll('button, input').forEach(b => { b.disabled = true; });
    try {
      await fn();
      dirty = true;
      render(focusSel);
      say(okText);
    } catch (e) {
      render(focusSel);
      say(e?.message || String(e), true);
    }
  }

  function nameSectionHtml() {
    const custom = isCustom ? '' : getCustomName(title);
    const original = isCustom ? '' : originalTitleName(title);
    const current = isCustom ? (getCustomCollection(colId)?.name || title.nombre) : (custom || original);
    return `
      <div style="${SECTION}border-top:none;padding-top:0;">
        <label for="libedit-name" style="font-weight:600;">Nombre que se muestra</label>
        <input class="colpick-filter" id="libedit-name" data-focusable type="text" maxlength="200" autocomplete="off" value="${esc(current)}">
        ${isCustom ? '' : `<span style="font-size:0.8rem;opacity:0.75;">Original: ${esc(original || '—')}${custom ? ' · ahora se muestra el tuyo' : ''}</span>`}
        <div style="${ROW}">
          <button class="btn" data-focusable type="button" id="libedit-save-name" style="${SMALL}">Guardar nombre</button>
          ${custom ? '<button class="btn-ghost" data-focusable type="button" id="libedit-reset-name" style="' + SMALL + '">Volver al original</button>' : ''}
        </div>
        <span style="font-size:0.78rem;opacity:0.65;">Solo cambia lo que ves en la app (todos los perfiles y equipos). El archivo, su caption y la identificación de TMDB no cambian.</span>
      </div>`;
  }

  function membershipHtml() {
    if (isCustom || !canJoinCustomCollection(title)) return '';
    const cols = listCustomCollections();
    return `
      <div style="${SECTION}">
        <strong>Mis colecciones</strong>
        <span style="font-size:0.8rem;opacity:0.75;">Puede estar en varias a la vez (y además en su colección de TMDB).</span>
        <div class="colpick-list" id="libedit-cols">
          ${cols.length ? cols.map((c) => {
            const on = isInCustomCollection(c, title);
            return `<button class="colpick-item" data-focusable type="button" data-col="${esc(c.id)}" aria-pressed="${on}">
              <span style="font-size:1.2rem;width:1.6rem;text-align:center;">${on ? '☑' : '☐'}</span>
              <span class="colpick-name">${esc(c.name)}</span>
              <span class="colpick-count">${c.members.length} ${c.members.length === 1 ? 'título' : 'títulos'}</span>
            </button>`;
          }).join('') : '<p style="margin:0;opacity:0.75;">Aún no tienes colecciones propias.</p>'}
        </div>
        <div style="${ROW}">
          <input class="colpick-filter" id="libedit-new" data-focusable type="text" maxlength="200" autocomplete="off" placeholder="Nueva colección (p. ej. Navidad, Para ver con niños…)" style="flex:1 1 220px;">
          <button class="btn" data-focusable type="button" id="libedit-create" style="${SMALL}">Crear y añadir</button>
        </div>
      </div>`;
  }

  function customCollectionHtml() {
    if (!isCustom) return '';
    const titles = getTitles?.() || [];
    const { col, items, missing } = resolveCustomCollection(colId, titles);
    if (!col) return `<p>Esta colección ya no existe.</p>`;
    const memberKeys = new Set(col.members.flatMap(m => [m.k, m.alt].filter(Boolean)));
    const rows = col.members.map((m, i) => {
      const it = items.find(x => x.member === m);
      const t = it?.title;
      const isPoster = col.posterKey && col.posterKey === m.k;
      const label = t ? `${shownTitleName(t)}${yearOf(t) ? ` (${yearOf(t)})` : ''}` : `${m.n || m.k} · no está en la biblioteca`;
      return `<div class="libedit-member" style="${ROW}justify-content:space-between;padding:0.3rem 0;border-bottom:1px solid rgba(255,255,255,0.06);">
        <span style="flex:1 1 200px;min-width:0;overflow-wrap:anywhere;${t ? '' : 'opacity:0.6;'}">${t?.metadata?.poster ? `<img src="${esc(t.metadata.poster)}" alt="" loading="lazy" style="width:28px;height:42px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:0.4rem;">` : ''}${esc(label)} <small style="opacity:0.6;">${t ? kindLabel(t) : ''}${isPoster ? ' · cartel' : ''}</small></span>
        <span style="${ROW}">
          <button class="btn-ghost" data-focusable type="button" data-up="${esc(m.k)}" title="Subir" aria-label="Subir" style="${SMALL}" ${i === 0 ? 'disabled' : ''}>▲</button>
          <button class="btn-ghost" data-focusable type="button" data-down="${esc(m.k)}" title="Bajar" aria-label="Bajar" style="${SMALL}" ${i === col.members.length - 1 ? 'disabled' : ''}>▼</button>
          ${t?.metadata?.poster && !isPoster ? `<button class="btn-ghost" data-focusable type="button" data-poster="${esc(m.k)}" title="Usar su cartel para la colección" style="${SMALL}">🖼 Cartel</button>` : ''}
          <button class="btn-ghost" data-focusable type="button" data-remove="${esc(m.k)}" style="${SMALL}color:#fca5a5;">Quitar</button>
        </span>
      </div>`;
    }).join('');
    const q = norm(addQuery);
    const candidates = q ? titles.filter(t => canJoinCustomCollection(t) && !t.isExternal && ![titleKeys(t).key, titleKeys(t).alt].some(k => k && memberKeys.has(k)))
      .filter(t => norm(shownTitleName(t)).includes(q) || norm(originalTitleName(t)).includes(q) || norm(t.nombre).includes(q))
      .slice(0, 30) : [];
    return `
      <div style="${SECTION}">
        <strong>Títulos de la colección (${items.length}${missing.length ? ` · ${missing.length} sin encontrar` : ''})</strong>
        <div id="libedit-members">${rows || '<p style="margin:0;opacity:0.75;">La colección está vacía: no se mostrará hasta que añadas algo.</p>'}</div>
      </div>
      <div style="${SECTION}">
        <label for="libedit-add-q" style="font-weight:600;">Añadir películas o series</label>
        <input class="colpick-filter" id="libedit-add-q" data-focusable type="search" autocomplete="off" placeholder="Buscar en la biblioteca…" value="${esc(addQuery)}">
        <div class="colpick-list" id="libedit-add-list">
          ${q && !candidates.length ? '<p style="margin:0;opacity:0.75;">Nada coincide (o ya está en la colección).</p>' : ''}
          ${candidates.map((t) => `<button class="colpick-item" data-focusable type="button" data-add="${esc(t.id)}">
            ${t.metadata?.poster ? `<img src="${esc(t.metadata.poster)}" alt="" loading="lazy">` : '<span class="colpick-noposter">🎬</span>'}
            <span class="colpick-name">${esc(shownTitleName(t))}${yearOf(t) ? ` (${yearOf(t)})` : ''}</span>
            <span class="colpick-count">＋ ${kindLabel(t)}</span>
          </button>`).join('')}
        </div>
      </div>
      <div style="${SECTION}">
        <button class="btn-ghost" data-focusable type="button" id="libedit-delete" style="${SMALL}color:#fff;background:#b91c1c;border-color:#b91c1c;align-self:flex-start;">🗑 Borrar colección</button>
        <span style="font-size:0.78rem;opacity:0.65;">Borra solo la colección: las películas y series siguen en la biblioteca.</span>
      </div>`;
  }

  function render(focusSel = null) {
    root.innerHTML = `${nameSectionHtml()}${membershipHtml()}${customCollectionHtml()}<p class="colpick-msg" id="libedit-msg" role="status" aria-live="polite"></p>`;
    wire();
    if (focusSel) {
      const el = root.querySelector(focusSel) || root.querySelector('#libedit-name');
      setTimeout(() => el?.focus?.({ preventScroll: false }), 0);
    }
  }

  function wire() {
    const nameInput = root.querySelector('#libedit-name');
    const saveName = () => act(async () => {
      if (isCustom) await renameCustomCollection(colId, nameInput.value);
      else await setCustomName(title, nameInput.value);
    }, 'Nombre guardado.', '#libedit-save-name');
    root.querySelector('#libedit-save-name')?.addEventListener('click', saveName);
    nameInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveName(); } });
    root.querySelector('#libedit-reset-name')?.addEventListener('click', () => act(() => setCustomName(title, ''), 'Se muestra de nuevo el nombre original.', '#libedit-save-name'));

    root.querySelectorAll('[data-col]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.col;
      const col = listCustomCollections().find(c => c.id === id);
      if (!col) return;
      const on = isInCustomCollection(col, title);
      act(() => (on ? removeFromCustomCollection(id, title) : addToCustomCollection(id, title)),
        on ? `Quitada de «${col.name}».` : `Añadida a «${col.name}».`, `[data-col="${CSS.escape(id)}"]`);
    }));
    const newInput = root.querySelector('#libedit-new');
    const create = () => act(async () => {
      const col = await createCustomCollection(newInput.value, title);
      return col;
    }, 'Colección creada con este título.', '#libedit-new');
    root.querySelector('#libedit-create')?.addEventListener('click', create);
    newInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); create(); } });

    if (!isCustom) return;
    const titles = () => getTitles?.() || [];
    root.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => act(() => removeMemberByKey(colId, b.dataset.remove), 'Quitado de la colección.', '#libedit-members [data-remove], #libedit-add-q')));
    root.querySelectorAll('[data-up]').forEach((b) => b.addEventListener('click', () => act(() => moveCollectionMember(colId, b.dataset.up, -1), '', `[data-up="${CSS.escape(b.dataset.up)}"]:not([disabled]), [data-down="${CSS.escape(b.dataset.up)}"]`)));
    root.querySelectorAll('[data-down]').forEach((b) => b.addEventListener('click', () => act(() => moveCollectionMember(colId, b.dataset.down, 1), '', `[data-down="${CSS.escape(b.dataset.down)}"]:not([disabled]), [data-up="${CSS.escape(b.dataset.down)}"]`)));
    root.querySelectorAll('[data-poster]').forEach((b) => b.addEventListener('click', () => act(() => setCollectionPoster(colId, b.dataset.poster), 'Cartel de la colección cambiado.', '#libedit-members [data-remove]')));
    root.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => {
      const t = titles().find(x => String(x.id) === b.dataset.add);
      if (!t) return;
      act(() => addToCustomCollection(colId, t), `Añadido: ${shownTitleName(t)}.`, '#libedit-add-list .colpick-item, #libedit-add-q');
    }));
    const q = root.querySelector('#libedit-add-q');
    let timer = null;
    q?.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        addQuery = q.value;
        const pos = q.selectionStart;
        render('#libedit-add-q');
        const again = root.querySelector('#libedit-add-q');
        try { again?.setSelectionRange(pos, pos); } catch (_) {}
      }, 250);
    });
    root.querySelector('#libedit-delete')?.addEventListener('click', () => {
      const name = getCustomCollection(colId)?.name || title.nombre;
      if (!confirm(`¿Borrar la colección «${name}»? Las películas y series no se borran.`)) return;
      act(async () => { await deleteCustomCollection(colId); deleted = true; }, 'Colección borrada.', null).then(() => close());
    });
  }

  render(isCustom ? '#libedit-name' : '#libedit-name');
}
