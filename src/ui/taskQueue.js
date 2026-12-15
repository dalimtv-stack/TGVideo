// src/ui/taskQueue.js
// Cola FIFO para las tareas de la barra inferior (subidas, descargas y resubidas).
// - Por defecto ejecuta una tarea cada vez (concurrency = 1).
// - Tareas en espera: botones ▲ / ▼ para cambiar su turno y «Forzar» para iniciarla ya, en paralelo
//   con la que está en marcha. La forzada no ocupa el hueco de la cola: la siguiente en espera sigue
//   saliendo a su turno normal.
// - Tarea forzada en marcha: botón «Desforzar». La tarea se detiene sin perder lo transferido (queda
//   en pausa interna) y vuelve a la cola normal como la primera en salir; cuando le toca, sigue
//   desde donde se quedó. Se puede mover o volver a forzar como cualquier otra en espera.
// - Una tarea cancelada mientras espera no llega a ejecutarse (o, si estaba retenida, se corta).
// Los botones y su pintado están en uploadTasks.js; aquí solo se decide el orden y cuándo arranca.

import {
  markTaskQueued,
  markTaskRunning,
  setTaskQueuePosition,
  holdTask,
  releaseTask,
  isTaskCancelled,
  refreshUploadBar,
  syncQueueOrder,
} from './uploadTasks.js';

/**
 * @param {object} opts
 * @param {(item: any, taskId: string) => Promise<any>} opts.run   Trabajo de cada tarea
 * @param {number} [opts.concurrency=1]                            Tareas a la vez sin forzar
 * @param {(taskId: string, item: any) => void} [opts.onCancelled] Aviso si se canceló esperando
 * @param {string} [opts.name]                                     Nombre para los logs
 */
export function createTaskQueue({ run, concurrency = 1, onCancelled = null, name = 'cola' } = {}) {
  // Entradas en espera: { taskId, item, resume? } · resume = promesa de una tarea ya iniciada y
  // retenida al desforzarla (al llegar su turno solo se suelta, no se vuelve a empezar).
  const pending = [];
  // Tareas en marcha: taskId → { forced, promise, item }
  const running = new Map();
  let active = 0;

  const controls = (taskId) => ({
    force: () => force(taskId),
    unforce: () => unforce(taskId),
    move: (dir) => move(taskId, dir),
  });

  function syncPositions() {
    pending.forEach((entry, idx) => setTaskQueuePosition(entry.taskId, idx, pending.length));
    // La lista de la barra sigue el turno real (también al desforzar, que pasa a ser la primera)
    syncQueueOrder(pending.map((e) => e.taskId));
    refreshUploadBar();
  }

  function track(taskId, forced, promise, item) {
    running.set(taskId, { forced, promise, item });
    markTaskRunning(taskId, forced, controls(taskId));
    promise
      .catch((err) => console.error(`[taskQueue:${name}] Error en la tarea`, taskId, err))
      .finally(() => {
        const cur = running.get(taskId);
        if (cur && cur.promise === promise) running.delete(taskId);
      });
  }

  function start(entry, forced) {
    if (!forced) active++;
    let promise;
    if (entry.resume) {
      // Tarea desforzada que vuelve a tocarle: se suelta la pausa interna y se espera a que acabe
      releaseTask(entry.taskId);
      promise = entry.resume;
    } else {
      promise = Promise.resolve().then(() => run(entry.item, entry.taskId));
    }
    const settled = promise.catch(() => {});
    track(entry.taskId, forced, settled, entry.item);
    settled.finally(() => {
      if (!forced) active = Math.max(0, active - 1);
      pump();
    });
  }

  function pump() {
    while (active < Math.max(1, concurrency) && pending.length) {
      const entry = pending.shift();
      if (isTaskCancelled(entry.taskId)) {
        if (entry.resume) releaseTask(entry.taskId);
        try { onCancelled?.(entry.taskId, entry.item); } catch (_) {}
        continue;
      }
      start(entry, false);
    }
    syncPositions();
  }

  function force(taskId) {
    const id = String(taskId);
    const idx = pending.findIndex((e) => e.taskId === id);
    if (idx < 0) return false;
    const [entry] = pending.splice(idx, 1);
    if (isTaskCancelled(id)) {
      if (entry.resume) releaseTask(id);
      try { onCancelled?.(id, entry.item); } catch (_) {}
      syncPositions();
      return false;
    }
    start(entry, true);
    syncPositions();
    return true;
  }

  function unforce(taskId) {
    const id = String(taskId);
    const cur = running.get(id);
    if (!cur || !cur.forced || isTaskCancelled(id)) return false;
    running.delete(id);
    // Se retiene (pausa interna, sin perder lo transferido) y pasa a ser la primera de la cola
    holdTask(id);
    pending.unshift({ taskId: id, item: cur.item, resume: cur.promise });
    markTaskQueued(id, controls(id));
    pump();
    return true;
  }

  function move(taskId, dir) {
    const id = String(taskId);
    const idx = pending.findIndex((e) => e.taskId === id);
    if (idx < 0) return null;
    const to = dir === 'first' ? 0 : dir === 'last' ? pending.length - 1 : idx + (Number(dir) < 0 ? -1 : 1);
    if (to < 0 || to >= pending.length || to === idx) return null;
    const [entry] = pending.splice(idx, 1);
    pending.splice(to, 0, entry);
    syncPositions();
    return pending.map((e) => e.taskId);
  }

  function enqueue(taskId, item) {
    const id = String(taskId);
    pending.push({ taskId: id, item });
    markTaskQueued(id, controls(id));
    pump();
    return id;
  }

  return {
    enqueue,
    force,
    unforce,
    move,
    pendingCount: () => pending.length,
    activeCount: () => active,
  };
}
