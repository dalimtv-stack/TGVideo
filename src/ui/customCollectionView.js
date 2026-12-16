// src/ui/customCollectionView.js
// Colección propia abierta: cuadrícula con sus películas y series (cada una abre su ficha normal,
// también las series) y botón «✎ Editar colección» en la cabecera.
// Se usa la misma cuadrícula que el resto de la biblioteca (showGroupGrid de libraryViews.js).
import { resolveCustomCollection } from '../library/libraryCustom.js';
import { showLibraryEditModal } from './libraryEditModal.js';

/**
 * @param {object} opts
 * @param {object} opts.title                 título de la colección propia (isCustomCollection)
 * @param {() => object[]} opts.getTitles
 * @param {(row:object) => void} opts.showGrid
 * @param {() => void} opts.back              a dónde vuelve «←»
 * @param {() => void} opts.regroup           rehace la biblioteca tras un cambio
 * @returns {boolean} false si la colección ya no existe o está vacía
 */
export function openCustomCollection({ title, getTitles, showGrid, back, regroup }) {
  const id = title?.customCollectionId;
  const { col, items } = resolveCustomCollection(id, getTitles?.() || []);
  if (!col || !items.length) return false;
  const row = {
    id: title.id,
    title: col.name,
    items: items.map(x => x.title),
    onBack: back,
  };
  // También al volver a la cuadrícula desde la ficha de uno de sus títulos
  row.afterRender = () => addEditButton({ title, getTitles, showGrid, back, regroup, rowId: row.id });
  showGrid(row);
  return true;
}

function addEditButton({ title, getTitles, showGrid, back, regroup, rowId }) {
  const header = document.querySelector(`.grid-screen[data-grid-id="${CSS.escape(String(rowId))}"] .grid-header`);
  if (!header || header.querySelector('#grid-btn-edit-collection')) return;
  const btn = document.createElement('button');
  btn.className = 'btn-icon';
  btn.id = 'grid-btn-edit-collection';
  btn.type = 'button';
  btn.setAttribute('data-focusable', '');
  btn.title = 'Editar colección (nombre, títulos, cartel)';
  btn.setAttribute('aria-label', 'Editar colección');
  btn.style.cssText = 'font-size:1.1rem;margin-right:0.4rem;';
  btn.textContent = '✎';
  const tools = header.querySelector('.grid-tools');
  header.insertBefore(btn, tools || null);
  btn.addEventListener('click', () => {
    showLibraryEditModal({
      title,
      getTitles,
      onChanged: ({ deleted } = {}) => {
        regroup?.();
        const fresh = (getTitles?.() || []).find(t => t.isCustomCollection && t.customCollectionId === title.customCollectionId);
        if (deleted || !fresh || !openCustomCollection({ title: fresh, getTitles, showGrid, back, regroup })) back?.();
        else setTimeout(() => document.getElementById('grid-btn-edit-collection')?.focus({ preventScroll: true }), 50);
      },
    });
  });
}
