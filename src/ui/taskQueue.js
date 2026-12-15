// src/ui/taskQueue.js
// Cola FIFO para las tareas de la barra inferior (subidas, descargas y resubidas).
// - Por defecto ejecuta una tarea cada vez (concurrency = 1), como hasta ahora.
// - Las tareas en espera muestran el botón «Forzar» (uploadTasks.js): al pulsarlo esa tarea se
//   saca de la cola y arranca enseguida, en paralelo con la que ya estaba en marcha. La forzada no
//   ocupa el hueco de la cola, así que la siguiente en espera sigue saliendo a su turno normal.
// - Una tarea cancelada mientras espera no llega a ejecutarse.

import { markTaskQueued, markTaskRunning, isTaskCancelled } from './uploadTasks.js';

/**
 * @param {object} opts
 * @param {(item: any, taskId: string) => Promise<any>} opts.run   Trabajo de cada tarea
 * @param {number} [opts.concurrency=1]                            Tareas a la vez sin forzar
 * @param {(taskId: string, item: any) => void} [opts.onCancelled] Aviso si se canceló esperando
 * @param {string} [opts.name]                                     Nombre para los logs
 */
export function createTaskQueue({ run, concurrency = 1, onCancelled = null, name = 'cola' } = {}) {
  const pending = []; // [{ taskId, item }]
  let active = 0;

  function start(entry, forced) {
    if (!forced) active++;
    markTaskRunning(entry.taskId, forced);
    Promise.resolve()
      .then(() => run(entry.item, entry.taskId))
      .catch((err) => console.error(`[taskQueue:${name}] Error en la tarea`, entry.taskId, err))
      .finally(() => {
        if (!forced) active = Math.max(0, active - 1);
        pump();
      });
  }

  function pump() {
    while (active < Math.max(1, concurrency) && pending.length) {
      const entry = pending.shift();
      if (isTaskCancelled(entry.taskId)) {
        try { onCancelled?.(entry.taskId, entry.item); } catch (_) {}
        continue;
      }
      start(entry, false);
    }
  }

  function force(taskId) {
    const id = String(taskId);
    const idx = pending.findIndex((e) => e.taskId === id);
    if (idx < 0) return false;
    const [entry] = pending.splice(idx, 1);
    if (isTaskCancelled(id)) {
      try { onCancelled?.(id, entry.item); } catch (_) {}
      return false;
    }
    start(entry, true);
    return true;
  }

  function enqueue(taskId, item) {
    const id = String(taskId);
    pending.push({ taskId: id, item });
    markTaskQueued(id, () => force(id));
    pump();
    return id;
  }

  return {
    enqueue,
    force,
    pendingCount: () => pending.length,
    activeCount: () => active,
  };
}
