// src/player/streamDiag.js
// Diagnóstico de velocidad visible EN PANTALLA (pensado para la TV, sin PC ni consola).
// Se activa en Perfil → Desarrollador:
//  - «Mostrar velocidad en el reproductor»: panel arriba a la derecha con MB/s, mín/máx por segundo,
//    latencia, MB listos por delante, esperas del reproductor y lag del hilo JS (cifrado/CPU).
//  - «Prueba de velocidad en el próximo vídeo»: 10 s después de abrir un vídeo ejecuta window.__tgBench()
//    (concurrencias 1, 2, 4, 8 y 12) y deja el resultado en el panel. Se desmarca sola al terminar.
// Los datos los calcula readAhead.js (window.__tgStreamStats y window.__tgBench).
// Cada resumen se escribe también con console.log, así entra en el «Log de depuración en Telegram».

const KEY_SHOW = 'tgvideo_stream_diag';
const KEY_BENCH = 'tgvideo_bench_pending';
const PANEL_ID = 'tg-stream-diag';

const read = (k) => { try { return localStorage.getItem(k) === '1'; } catch (_) { return false; } };
const write = (k, v) => { try { v ? localStorage.setItem(k, '1') : localStorage.removeItem(k); } catch (_) {} };

export const isStreamDiagEnabled = () => read(KEY_SHOW);
export const setStreamDiagEnabled = (v) => write(KEY_SHOW, v);
export const isBenchPending = () => read(KEY_BENCH);
export const setBenchPending = (v) => write(KEY_BENCH, v);

let timer = null;
let benchTimer = null;
let benchHtml = '';
let lastLogAt = 0;
let openCount = 0;

function panel() {
  let el = document.getElementById(PANEL_ID);
  if (el) return el;
  el = document.createElement('div');
  el.id = PANEL_ID;
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = [
    'position:fixed', 'top:1.5vh', 'right:1.5vw', 'z-index:2147483647', 'pointer-events:none',
    'max-width:46vw', 'padding:0.8vh 1.1vw', 'border-radius:8px', 'background:rgba(0,0,0,0.72)',
    'color:#e2e8f0', 'font:500 1.6vh/1.45 ui-monospace,Menlo,Consolas,monospace', 'white-space:pre-wrap',
    'border:1px solid rgba(255,255,255,0.18)',
  ].join(';');
  document.body.appendChild(el);
  return el;
}

function render() {
  const s = (typeof window !== 'undefined' && window.__tgStreamStats) || null;
  const el = panel();
  const lines = [];
  if (!s || s.mBps == null) {
    lines.push('Velocidad: midiendo… (se actualiza cada 5 s)');
  } else {
    lines.push(`Velocidad: ${s.mBps} MB/s (${s.mbps} Mbps)`);
    lines.push(`Por segundo: ${s.minMBps} – ${s.maxMBps} MB/s`);
    lines.push(`Latencia por trozo: ${s.latencyMs} ms · en vuelo ${s.inflight}`);
    lines.push(`Listo por delante: ${s.aheadMB} MB · caché ${s.cached} trozos`);
    lines.push(`Esperas del reproductor: ${s.starved} (${s.starvedMs} ms)`);
    lines.push(`Lag JS (CPU): ${s.lagMs} / máx ${s.lagMaxMs} ms · errores ${s.errors ?? 0}`);
    if (s.gateLimit != null) lines.push(`Descargas a la vez: ${s.gateLimit} · Telegram pidió esperar ${s.tgWaits ?? 0}`);
    const t = Date.now();
    if (t - lastLogAt >= 5000) {
      lastLogAt = t;
      console.log(`[diag] ${s.mBps} MB/s (${s.minMBps}-${s.maxMBps}) · lat ${s.latencyMs} ms · vuelo ${s.inflight} · delante ${s.aheadMB} MB · esperas ${s.starved}/${s.starvedMs} ms · lag ${s.lagMs}/${s.lagMaxMs} ms`);
    }
  }
  el.innerHTML = '';
  el.textContent = lines.join('\n');
  if (benchHtml) {
    const b = document.createElement('div');
    b.style.cssText = 'margin-top:0.8vh;padding-top:0.8vh;border-top:1px solid rgba(255,255,255,0.2)';
    b.textContent = benchHtml;
    el.appendChild(b);
  }
}

async function runBench() {
  if (typeof window === 'undefined' || typeof window.__tgBench !== 'function') {
    benchHtml = 'Prueba de velocidad: no disponible en esta versión de readAhead.js';
    return;
  }
  setBenchPending(false);
  benchHtml = 'Prueba de velocidad: PAUSA EL VÍDEO para empezar (espera hasta 30 s)…\nLa precarga se detiene mientras mide.';
  render();
  try {
    const rows = await window.__tgBench();
    if (!rows?.length) { benchHtml = 'Prueba de velocidad: sin datos'; return; }
    benchHtml = 'Prueba de velocidad (conexiones a la vez → MB/s · latencia · lag JS · errores)\n'
      + rows.map(r => `${String(r.concurrencia).padStart(2)} → ${r['MB/s']} MB/s · ${r['latencia ms']} ms · ${r['lag JS ms (medio/máx)']} · ${r.errores}${r.aviso ? ' ⚠ ' + r.aviso : ''}`).join('\n');
    console.log('[diag] Prueba de velocidad:', JSON.stringify(rows));
  } catch (err) {
    benchHtml = `Prueba de velocidad: error (${err?.message || err})`;
  }
  render();
}

/** Llamar al abrir un vídeo. No hace nada si el diagnóstico está desactivado. */
export function startStreamDiag() {
  if (typeof document === 'undefined') return;
  const show = isStreamDiagEnabled();
  const bench = isBenchPending();
  if (!show && !bench) return;
  openCount++;
  benchHtml = '';
  render();
  if (!timer) timer = setInterval(render, 1000);
  if (bench && !benchTimer) {
    benchHtml = 'Prueba de velocidad en 10 s… pausa el vídeo.';
    benchTimer = setTimeout(() => { benchTimer = null; runBench(); }, 10000);
  }
}

/** Llamar al cerrar un vídeo. */
export function stopStreamDiag() {
  openCount = Math.max(0, openCount - 1);
  if (openCount > 0) return;
  if (timer) { clearInterval(timer); timer = null; }
  if (benchTimer) { clearTimeout(benchTimer); benchTimer = null; }
  document.getElementById(PANEL_ID)?.remove();
}
