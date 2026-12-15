// src/ui/uploadTasks.js
// Shared bottom-bar task list for downloads, uploads, Telegram forwards, and bulk caption edits.
// Botones por tarea: en espera → «Forzar» (la inicia ya, en paralelo; ver taskQueue.js) y «Parar»;
// en marcha → «Pausar»/«Reanudar», «Reiniciar» y «Parar»; terminada → «×».

import { isShown } from './visibility.js';
const tasks = new Map();
let bar = null;
let showBtn = null;
let isHidden = false;
let hiddenSide = 'right'; // 'left' | 'right'
let isMaximized = false;

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ensureBar() {
  let existing = document.getElementById('admin-global-upload-bar') || bar;
  if (!existing || !existing.isConnected) {
    existing = document.createElement('div');
    existing.id = 'admin-global-upload-bar';
    existing.className = 'admin-global-upload-bar';
    document.body.appendChild(existing);
  }

  if (!existing._hasUploadTasksListener) {
    existing._hasUploadTasksListener = true;
    existing.addEventListener('click', (e) => {
      const toggleMaxBtn = e.target.closest('[data-toggle-maximize]');
      if (toggleMaxBtn) {
        e.preventDefault();
        e.stopPropagation();
        isMaximized = !isMaximized;
        render();
        setTimeout(() => {
          const btn = document.querySelector('.upload-bar-btn-restore, #upload-bar-btn-toggle-max');
          btn?.focus?.({ preventScroll: true });
        }, 50);
        return;
      }

      const hideSideBtn = e.target.closest('[data-hide-side]');
      if (hideSideBtn) {
        e.preventDefault();
        e.stopPropagation();
        hiddenSide = hideSideBtn.dataset.hideSide || 'right';
        isHidden = true;
        isMaximized = false;
        render();
        setTimeout(() => {
          const pill = document.getElementById('btn-show-upload-bar');
          if (isShown(pill)) {
            pill.focus({ preventScroll: true });
          } else {
            const ret = document.querySelector('.modal-overlay [data-focusable], .admin-main [data-focusable], .home-nav-item.active, .row-track .lib-card, .category-grid .lib-card, [data-focusable]');
            ret?.focus?.({ preventScroll: true });
          }
        }, 50);
        return;
      }

      const hideBtn = e.target.closest('#upload-bar-btn-hide');
      if (hideBtn) {
        e.preventDefault();
        e.stopPropagation();
        hiddenSide = 'right';
        isHidden = true;
        isMaximized = false;
        render();
        setTimeout(() => {
          const pill = document.getElementById('btn-show-upload-bar');
          if (isShown(pill)) {
            pill.focus({ preventScroll: true });
          } else {
            const ret = document.querySelector('.modal-overlay [data-focusable], .admin-main [data-focusable], .home-nav-item.active, .row-track .lib-card, .category-grid .lib-card, [data-focusable]');
            ret?.focus?.({ preventScroll: true });
          }
        }, 50);
        return;
      }

      const forceTaskBtn = e.target.closest('[data-force-task]');
      if (forceTaskBtn) {
        e.preventDefault();
        e.stopPropagation();
        const id = forceTaskBtn.dataset.forceTask;
        forceTask(id);
        // Tras repintar, el foco del mando pasa al botón «Pausar» de esa misma tarea
        setTimeout(() => {
          const next = document.querySelector(`[data-pause-task="${CSS.escape ? CSS.escape(id) : id}"]`);
          next?.focus?.({ preventScroll: true });
        }, 50);
        return;
      }

      const pauseTaskBtn = e.target.closest('[data-pause-task]');
      if (pauseTaskBtn) {
        e.preventDefault();
        e.stopPropagation();
        pauseTask(pauseTaskBtn.dataset.pauseTask);
        return;
      }

      const resumeTaskBtn = e.target.closest('[data-resume-task]');
      if (resumeTaskBtn) {
        e.preventDefault();
        e.stopPropagation();
        resumeTask(resumeTaskBtn.dataset.resumeTask);
        return;
      }

      const restartTaskBtn = e.target.closest('[data-restart-task]');
      if (restartTaskBtn) {
        e.preventDefault();
        e.stopPropagation();
        restartTask(restartTaskBtn.dataset.restartTask);
        return;
      }

      const cancelTaskBtn = e.target.closest('[data-cancel-task]');
      if (cancelTaskBtn) {
        e.preventDefault();
        e.stopPropagation();
        cancelTask(cancelTaskBtn.dataset.cancelTask);
        return;
      }

      const stopAllBtn = e.target.closest('[data-stop-all]');
      if (stopAllBtn) {
        e.preventDefault();
        e.stopPropagation();
        stopAllTasks();
        return;
      }

      const closeTaskBtn = e.target.closest('[data-close-task]');
      if (closeTaskBtn) {
        e.preventDefault();
        e.stopPropagation();
        tasks.delete(closeTaskBtn.dataset.closeTask);
        render();
        return;
      }

      const clearFinishedBtn = e.target.closest('[data-clear-finished]');
      if (clearFinishedBtn) {
        e.preventDefault();
        e.stopPropagation();
        for (const [id, task] of tasks) {
          if (task.done || task.error) tasks.delete(id);
        }
        render();
        return;
      }
    });
  }

  bar = existing;
  return bar;
}

function ensureShowButton(side = 'right') {
  showBtn = document.getElementById('btn-show-upload-bar') || showBtn;
  if (!showBtn || !showBtn.isConnected) {
    showBtn = document.createElement('button');
    showBtn.id = 'btn-show-upload-bar';
    showBtn.type = 'button';
    showBtn.setAttribute('data-focusable', '');
    showBtn.setAttribute('tabindex', '0');
    showBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      isHidden = false;
      render();
      setTimeout(() => {
        const targetFocus = side === 'left'
          ? (document.getElementById('upload-bar-btn-hide-left') || document.getElementById('upload-bar-btn-hide'))
          : (document.getElementById('upload-bar-btn-hide-right') || document.getElementById('upload-bar-btn-hide'));
        targetFocus?.focus?.({ preventScroll: true });
      }, 50);
    });
    document.body.appendChild(showBtn);
  }

  showBtn.style.cssText = `
    position: fixed;
    bottom: 16px;
    ${side === 'left' ? 'left: 20px; right: auto;' : 'right: 20px; left: auto;'}
    z-index: 1000000;
    background: #0284c7;
    color: #ffffff;
    border: 1px solid #38bdf8;
    border-radius: 9999px;
    padding: 0.5rem 1.15rem;
    font-size: 0.85rem;
    font-weight: 600;
    box-shadow: 0 6px 20px rgba(0,0,0,0.6);
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    transition: all 0.2s ease;
  `;

  return showBtn;
}

function render() {
  if (!tasks.size) {
    const b = document.getElementById('admin-global-upload-bar') || bar;
    b?.remove();
    bar = null;
    const s = document.getElementById('btn-show-upload-bar') || showBtn;
    s?.remove();
    showBtn = null;
    return;
  }

  const list = [...tasks.values()];
  const activeCount = list.filter(t => !t.done && !t.error).length;

  if (isHidden) {
    const el = document.getElementById('admin-global-upload-bar') || bar;
    if (el) {
      el.classList.add('is-hidden');
      el.classList.remove('is-maximized');
      el.style.setProperty('display', 'none', 'important');
    }
    const btn = ensureShowButton(hiddenSide);
    btn.style.display = 'flex';
    const sideArrow = hiddenSide === 'left' ? '▶' : '◀';
    btn.innerHTML = `<span>⏳ ${activeCount > 0 ? `${activeCount} activas` : 'Tareas'} · Mostrar ${sideArrow}</span>`;
    return;
  }

  if (showBtn) {
    showBtn.style.display = 'none';
  }

  const root = ensureBar();
  root.classList.remove('is-hidden');
  root.style.removeProperty('display');

  if (isMaximized) {
    root.className = 'admin-global-upload-bar is-maximized';
    root.style.height = '82vh';
    root.style.maxHeight = '82vh';
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
  } else {
    root.className = 'admin-global-upload-bar';
    root.style.height = '';
    root.style.maxHeight = '';
    root.style.display = 'block';
    root.style.flexDirection = '';
  }

  const scrollEl = root.querySelector('.admin-uploads-list');
  const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;

  // Contenedor principal: modo normal compacto o modo maximizado extendido
  root.innerHTML = `
    <div class="admin-uploads-container" style="max-width: 1200px; width: 100%; margin: 0 auto; display: flex; flex-direction: column; gap: 0.5rem; ${isMaximized ? 'height: 100%; flex: 1; min-height: 0;' : ''}">
      ${isMaximized ? `
        <div class="admin-uploads-header" style="display: flex; justify-content: space-between; align-items: center; padding-bottom: 0.55rem; border-bottom: 1px solid rgba(255,255,255,0.12); gap: 0.75rem; flex-wrap: wrap;">
          <div style="display: flex; align-items: center; gap: 0.65rem;">
            <span style="font-size: 1.25rem;">📋</span>
            <div>
              <div style="font-weight: 700; color: #f8fafc; font-size: 1.05rem; letter-spacing: -0.01em;">
                Cola de descargas y transferencias
              </div>
              <div style="font-size: 0.78rem; color: #94a3b8;">
                ${activeCount > 0 ? `${activeCount} tarea(s) en curso o pendientes` : 'Todas las tareas han finalizado'}
              </div>
            </div>
            <span style="font-size: 0.78rem; background: rgba(56,189,248,0.18); border: 1px solid rgba(56,189,248,0.35); color: #7dd3fc; padding: 2px 9px; border-radius: 9999px; font-weight: 600; margin-left: 0.4rem;">
              ${list.length} en total
            </span>
          </div>

          <div style="display: flex; align-items: center; gap: 0.6rem;">
            <button type="button" class="upload-bar-btn-restore" id="upload-bar-btn-restore-header" data-toggle-maximize data-focusable tabindex="0" title="Restaurar a la barra inferior normal" style="background: rgba(56,189,248,0.15); border: 1px solid rgba(56,189,248,0.4); border-radius: 5px; color: #38bdf8; padding: 0.35rem 0.85rem; font-size: 0.82rem; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 0.35rem; transition: background 0.15s;">
              <span>🗗</span><span>Restaurar barra</span>
            </button>
          </div>
        </div>
      ` : ''}

      <div class="admin-uploads-list" style="${isMaximized ? 'flex: 1; max-height: calc(82vh - 110px); min-height: 180px;' : 'max-height: 135px;'} overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 0.45rem; padding-right: 4px;">
        ${list.map(t => `
          <div class="admin-upload-bar-inner" data-task-id="${esc(t.id)}" style="display: flex; align-items: center; justify-content: space-between; gap: 1rem; min-height: 38px;">
            <div class="admin-upload-bar-left" style="display: flex; align-items: center; gap: 0.7rem; min-width: 0; flex: 1;">
              <span class="admin-upload-bar-icon" style="color: ${t.error ? '#f87171' : t.done ? '#34d399' : '#38bdf8'}; font-size: 1.05rem;">
                ${t.error ? '⚠️' : t.done ? '✓' : '<span class="admin-upload-spinner"></span>'}
              </span>
              <div style="min-width: 0; overflow: hidden; flex: 1;">
                <div class="admin-upload-bar-title" style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #fff; font-size: 0.88rem;">
                  ${t.forced && !t.done && !t.error ? '<span title="Iniciada a la fuerza, en paralelo con la cola" style="font-size: 0.7rem; font-weight: 700; color: #e9d5ff; background: rgba(168,85,247,0.25); border: 1px solid rgba(168,85,247,0.5); border-radius: 4px; padding: 0 5px; margin-right: 5px;">⚡ Forzada</span>' : ''}<strong>${esc(t.title)}</strong>
                </div>
                <div class="admin-upload-bar-sub" style="color: ${t.error ? '#f87171' : t.done ? '#34d399' : '#94a3b8'}; font-size: 0.78rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                  ${esc(t.status)}
                </div>
              </div>
            </div>
            <div class="admin-upload-bar-right" style="display: flex; align-items: center; gap: 0.5rem; flex: 0 0 auto; min-width: 320px; justify-content: flex-end;">
              <div class="admin-upload-bar-track" style="flex: 1; min-width: 80px; height: 7px; background: rgba(255,255,255,0.15); border-radius: 9px; overflow: hidden;">
                <div class="admin-upload-bar-fill" style="width: ${Math.max(0, Math.min(100, Number(t.percent) || 0))}%; height: 100%; background: ${t.error ? '#ef4444' : t.done ? '#10b981' : t.paused ? '#eab308' : '#38bdf8'}; transition: width 0.3s ease;"></div>
              </div>
              <span class="admin-upload-bar-pct" style="width: 38px; text-align: right; color: #fff; font-size: 0.82rem; font-weight: 600;">
                ${Math.round(Number(t.percent) || 0)}%
              </span>
              ${t.done || t.error ? `
                <button type="button" data-close-task="${esc(t.id)}" title="Quitar de la lista" aria-label="Cerrar tarea" data-focusable tabindex="0" style="background: transparent; border: 0; color: #94a3b8; font-size: 1.15rem; cursor: pointer; padding: 0 5px; line-height: 1;">×</button>
              ` : `
                ${t.queued ? `
                  <button type="button" data-force-task="${esc(t.id)}" title="Iniciar ya esta tarea, en paralelo con la que está en marcha" aria-label="Forzar inicio" data-focusable tabindex="0" style="background: rgba(168,85,247,0.22); border: 1px solid rgba(168,85,247,0.5); color: #e9d5ff; font-size: 0.75rem; font-weight: 600; border-radius: 4px; padding: 2px 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; line-height: 1.2;">
                    <span>⚡</span><span>Forzar</span>
                  </button>
                ` : t.paused ? `
                  <button type="button" data-resume-task="${esc(t.id)}" title="Reanudar esta subida" aria-label="Reanudar subida" data-focusable tabindex="0" style="background: rgba(34,197,94,0.22); border: 1px solid rgba(34,197,94,0.45); color: #86efac; font-size: 0.75rem; font-weight: 600; border-radius: 4px; padding: 2px 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; line-height: 1.2;">
                    <span>▶</span><span>Reanudar</span>
                  </button>
                ` : `
                  <button type="button" data-pause-task="${esc(t.id)}" title="Pausar esta subida" aria-label="Pausar subida" data-focusable tabindex="0" style="background: rgba(234,179,8,0.22); border: 1px solid rgba(234,179,8,0.45); color: #fef08a; font-size: 0.75rem; font-weight: 600; border-radius: 4px; padding: 2px 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; line-height: 1.2;">
                    <span>⏸</span><span>Pausar</span>
                  </button>
                `}
                ${t.queued ? '' : `<button type="button" data-restart-task="${esc(t.id)}" title="Reiniciar esta subida" aria-label="Reiniciar subida" data-focusable tabindex="0" style="background: rgba(56,189,248,0.22); border: 1px solid rgba(56,189,248,0.45); color: #7dd3fc; font-size: 0.75rem; font-weight: 600; border-radius: 4px; padding: 2px 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; line-height: 1.2;">
                  <span>🔄</span><span>Reiniciar</span>
                </button>`}
                <button type="button" data-cancel-task="${esc(t.id)}" title="Cancelar este proceso" aria-label="Cancelar proceso" data-focusable tabindex="0" style="background: rgba(239,68,68,0.22); border: 1px solid rgba(239,68,68,0.45); color: #fca5a5; font-size: 0.75rem; font-weight: 600; border-radius: 4px; padding: 2px 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; line-height: 1.2;">
                  <span>⏹</span><span>Parar</span>
                </button>
              `}
            </div>
          </div>
        `).join('')}
      </div>

      <!-- Barra inferior de control: Ocultar (izq/der), Maximizar/Restaurar, Parar todo y Limpiar -->
      <div style="display: flex; justify-content: space-between; align-items: center; color: #94a3b8; font-size: 0.78rem; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 0.4rem; margin-top: auto; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.5rem;">
          <button type="button" id="upload-bar-btn-hide-left" data-hide-side="left" data-focusable tabindex="0" aria-label="Ocultar a la izquierda" style="background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.18); border-radius: 4px; color: #cbd5e1; padding: 0.25rem 0.65rem; font-size: 0.78rem; cursor: pointer; display: flex; align-items: center; gap: 0.3rem;">
            <span>◀ Ocultar</span>
          </button>
          <button type="button" id="upload-bar-btn-toggle-max" data-toggle-maximize data-focusable tabindex="0" title="${isMaximized ? 'Restaurar tamaño original de la barra' : 'Maximizar la cola para ver todas las tareas pendientes'}" style="background: rgba(56,189,248,0.12); border: 1px solid rgba(56,189,248,0.3); border-radius: 4px; color: #38bdf8; padding: 0.25rem 0.75rem; font-size: 0.78rem; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 0.35rem;">
            <span>${isMaximized ? '🗗' : '⛶'}</span>
            <span>${isMaximized ? 'Restaurar barra' : 'Maximizar cola'}</span>
          </button>
        </div>

        <div style="display: flex; align-items: center; gap: 0.75rem; margin-left: auto;">
          <span class="admin-uploads-summary-count">${activeCount} activas · ${list.length} total</span>
          ${activeCount > 0 ? `
            <button type="button" id="upload-bar-btn-stop-all" data-stop-all data-focusable tabindex="0" title="Detener todos los procesos activos" style="background: #dc2626; color: #ffffff; border: 1px solid #ef4444; border-radius: 4px; padding: 0.25rem 0.75rem; font-size: 0.78rem; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 0.35rem; box-shadow: 0 2px 6px rgba(220,38,38,0.4);">
              <span>⏹</span> Detener todo
            </button>
          ` : ''}
          ${list.some(t => t.done || t.error) ? `
            <button type="button" data-clear-finished data-focusable tabindex="0" style="background: transparent; border: 0; color: #38bdf8; cursor: pointer; text-decoration: underline; font-size: 0.78rem;">
              Limpiar terminados
            </button>
          ` : ''}
          <button type="button" id="upload-bar-btn-hide-right" data-hide-side="right" data-focusable tabindex="0" aria-label="Ocultar a la derecha" style="background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.18); border-radius: 4px; color: #cbd5e1; padding: 0.25rem 0.65rem; font-size: 0.78rem; cursor: pointer; display: flex; align-items: center; gap: 0.3rem;">
            <span>Ocultar ▶</span>
          </button>
        </div>
      </div>
    </div>
  `;

  if (prevScrollTop > 0) {
    const newScrollEl = root.querySelector('.admin-uploads-list');
    if (newScrollEl) newScrollEl.scrollTop = prevScrollTop;
  }
}

export function startUploadTask(title, status = 'Iniciando…', percent = 0, onCancel = null) {
  const id = `task-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  tasks.set(id, {
    id,
    title,
    status,
    percent,
    done: false,
    error: false,
    cancelled: false,
    paused: false,
    queued: false,
    forced: false,
    restartRequested: false,
    savedStatus: '',
    abortController,
    onCancel: typeof onCancel === 'function' ? onCancel : null,
    onPause: null,
    onResume: null,
    onRestart: null,
    onForce: null,
  });
  render();
  return id;
}

export function updateUploadTask(id, patch = {}) {
  const current = tasks.get(String(id));
  if (!current) return;
  // Se modifica el mismo objeto (no una copia): quien espera en waitIfPaused o guarda la tarea
  // sigue viendo su estado real. Antes se sustituía por una copia y la tarea en pausa nunca se
  // enteraba de que se había reanudado.
  patch = { ...patch };
  const cleanPatch = { ...patch };
  delete cleanPatch.id;
  if (current.paused && cleanPatch.status !== undefined && !cleanPatch.done && !cleanPatch.error) {
    // En pausa se sigue mostrando «En pausa»; los avisos que lleguen (p. ej. el último bloque que
    // terminaba al pulsar Pausar, con su velocidad) no lo pisan.
    delete cleanPatch.status;
    delete patch.status;
  }
  Object.assign(current, cleanPatch);
  const updated = current;

  if (isHidden) {
    if (showBtn && showBtn.isConnected) {
      const list = [...tasks.values()];
      const activeCount = list.filter(t => !t.done && !t.error).length;
      const sideArrow = hiddenSide === 'left' ? '▶' : '◀';
      showBtn.innerHTML = `<span>⏳ ${activeCount > 0 ? `${activeCount} activas` : 'Tareas'} · Mostrar ${sideArrow}</span>`;
    }
    return;
  }

  const root = document.getElementById('admin-global-upload-bar');
  if (!root || !root.isConnected || !root.querySelector('.admin-uploads-list')) {
    render();
    return;
  }

  const taskRow = root.querySelector(`.admin-upload-bar-inner[data-task-id="${esc(id)}"]`);
  if (!taskRow) {
    render();
    return;
  }

  if (patch.status !== undefined) {
    const subEl = taskRow.querySelector('.admin-upload-bar-sub');
    if (subEl) subEl.textContent = patch.status;
  }

  const percentNum = Math.max(0, Math.min(100, Number(updated.percent) || 0));
  const fillEl = taskRow.querySelector('.admin-upload-bar-fill');
  if (fillEl) {
    fillEl.style.width = `${percentNum}%`;
    if (updated.error) fillEl.style.background = '#ef4444';
    else if (updated.done) fillEl.style.background = '#10b981';
    else if (updated.paused) fillEl.style.background = '#eab308';
    else fillEl.style.background = '#38bdf8';
  }

  const pctEl = taskRow.querySelector('.admin-upload-bar-pct');
  if (pctEl) {
    pctEl.textContent = `${Math.round(percentNum)}%`;
  }

  if (patch.done !== undefined || patch.error !== undefined) {
    render();
    return;
  }

  const countSpan = root.querySelector('.admin-uploads-summary-count');
  if (countSpan) {
    const list = [...tasks.values()];
    const activeCount = list.filter(t => !t.done && !t.error).length;
    countSpan.textContent = `${activeCount} activas · ${list.length} total`;
  }
}

export function finishUploadTask(id, status, percent = 100) {
  updateUploadTask(id, { status, percent, done: true, error: false });
}

export function failUploadTask(id, status) {
  updateUploadTask(id, { status, error: true, done: false });
}

export function removeUploadTask(id) {
  tasks.delete(String(id));
  render();
}

export function cancelTask(id) {
  const current = tasks.get(String(id));
  if (!current || current.done) return;
  current.cancelled = true;
  current.error = true;
  current.queued = false;
  current.onForce = null;
  current.status = 'Cancelado por el usuario';
  try { current.onCancel?.(); } catch (_) {}
  try { current.abortController?.abort(); } catch (_) {}
  document.dispatchEvent(new CustomEvent('tgv:task-cancelled', { detail: { taskId: String(id) } }));
  render();
}

export function stopAllTasks() {
  let stopped = 0;
  for (const [id, task] of tasks) {
    if (!task.done && !task.error) {
      task.cancelled = true;
      task.error = true;
      task.queued = false;
      task.onForce = null;
      task.status = 'Detenido por el usuario';
      try { task.onCancel?.(); } catch (_) {}
      try { task.abortController?.abort(); } catch (_) {}
      stopped++;
    }
  }
  document.dispatchEvent(new CustomEvent('tgv:tasks-stopped', { detail: { count: stopped } }));
  render();
}

export function isTaskCancelled(id) {
  const current = tasks.get(String(id));
  return Boolean(current?.cancelled);
}

export function pauseTask(id) {
  const current = tasks.get(String(id));
  if (!current || current.done || current.error || current.cancelled || current.queued) return;
  current.paused = true;
  current.savedStatus = current.status;
  current.status = `⏸ En pausa (${Math.round(current.percent || 0)}%)`;
  try { current.onPause?.(); } catch (_) {}
  document.dispatchEvent(new CustomEvent('tgv:task-paused', { detail: { taskId: String(id) } }));
  render();
}

export function resumeTask(id) {
  const current = tasks.get(String(id));
  if (!current || current.done || current.error || current.cancelled) return;
  current.paused = false;
  // No se recupera el texto anterior a la pausa: tenía la velocidad de entonces y parecía que
  // seguía subiendo a esa velocidad. El siguiente bloque enviado pone la velocidad real.
  current.savedStatus = '';
  current.status = `▶ Reanudando (${Math.round(current.percent || 0)}%)…`;
  try { current.onResume?.(); } catch (_) {}
  document.dispatchEvent(new CustomEvent('tgv:task-resumed', { detail: { taskId: String(id) } }));
  render();
}

export function restartTask(id) {
  const current = tasks.get(String(id));
  if (!current || current.done || current.queued) return;
  current.restartRequested = true;
  current.paused = false;
  current.cancelled = false;
  current.error = false;
  current.percent = 0;
  current.status = '🔄 Reiniciando subida…';
  try { current.onRestart?.(); } catch (_) {}
  document.dispatchEvent(new CustomEvent('tgv:task-restarted', { detail: { taskId: String(id) } }));
  render();
}

/**
 * Marca una tarea como «en cola, esperando turno». En la barra se ve el botón «Forzar» en vez de
 * «Pausar»; al pulsarlo se llama a onForce (taskQueue.js arranca la tarea en paralelo).
 */
export function markTaskQueued(id, onForce = null) {
  const current = tasks.get(String(id));
  if (!current || current.done || current.error) return;
  current.queued = true;
  current.forced = false;
  current.onForce = typeof onForce === 'function' ? onForce : null;
  render();
}

/** La tarea sale de la cola y empieza: vuelve a tener «Pausar» (y «Reiniciar»). */
export function markTaskRunning(id, forced = false) {
  const current = tasks.get(String(id));
  if (!current) return;
  const changed = current.queued || Boolean(current.forced) !== Boolean(forced);
  current.queued = false;
  current.forced = Boolean(forced);
  current.onForce = null;
  if (changed) render();
}

/** Botón «Forzar»: inicia ya una tarea que estaba esperando en la cola. */
export function forceTask(id) {
  const current = tasks.get(String(id));
  if (!current || !current.queued || current.done || current.error || current.cancelled) return false;
  const onForce = current.onForce;
  if (!onForce) return false;
  current.status = `⚡ Forzada: iniciando en paralelo…`;
  let started = false;
  try { started = onForce() !== false; } catch (err) { console.error('[uploadTasks] Error al forzar', err); }
  if (started) {
    document.dispatchEvent(new CustomEvent('tgv:task-forced', { detail: { taskId: String(id) } }));
  }
  render();
  return started;
}

export function isTaskQueued(id) {
  const current = tasks.get(String(id));
  return Boolean(current?.queued);
}

export function isTaskForced(id) {
  const current = tasks.get(String(id));
  return Boolean(current?.forced);
}

export function isTaskPaused(id) {
  const current = tasks.get(String(id));
  return Boolean(current?.paused);
}

export function isTaskRestartRequested(id) {
  const current = tasks.get(String(id));
  return Boolean(current?.restartRequested);
}

export function clearTaskRestart(id) {
  const current = tasks.get(String(id));
  if (current) current.restartRequested = false;
}

export async function waitIfPaused(id) {
  const key = String(id);
  let current = tasks.get(key);
  if (!current || !current.paused) return;
  // Se vuelve a leer la tarea en cada vuelta por si se ha quitado de la lista
  while (current && current.paused && !current.cancelled && !current.restartRequested) {
    await new Promise(r => setTimeout(r, 400));
    current = tasks.get(key);
  }
}

export function isUploadBarMaximized() {
  return isMaximized;
}

export function maximizeUploadBar() {
  if (!isMaximized) {
    isMaximized = true;
    render();
  }
}

export function restoreUploadBar() {
  if (isMaximized) {
    isMaximized = false;
    render();
  }
}

export function hideUploadBar(side = 'right') {
  hiddenSide = side;
  isHidden = true;
  isMaximized = false;
  render();
  setTimeout(() => {
    const pill = document.getElementById('btn-show-upload-bar');
    if (isShown(pill)) {
      pill.focus({ preventScroll: true });
    } else {
      const ret = document.querySelector('.modal-overlay [data-focusable], .admin-main [data-focusable], .home-nav-item.active, .row-track .lib-card, .category-grid .lib-card, [data-focusable]');
      ret?.focus?.({ preventScroll: true });
    }
  }, 50);
}

export function showUploadBar() {
  isHidden = false;
  render();
}
