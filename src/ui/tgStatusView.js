// src/ui/tgStatusView.js
// Ajustes > Desarrollador > «Estado Telegram».
// Muestra lo que recoge core/tgStatus.js: bloqueo por flood, reducción de velocidad (FLOOD_PREMIUM_WAIT),
// timeouts, reconexiones, conexiones paralelas por DC, velocidad del reproductor y tareas de subida/descarga.
// Lo local se repinta cada 2 s; las consultas a Telegram (latencia, Premium, configuración) solo al abrir
// y con «Comprobar ahora», para no gastar peticiones.
// Mando / D-pad: cada bloque es enfocable (data-focusable), así se baja por la ventana con las flechas.
// Se repinta solo el contenido de cada bloque, nunca el bloque, para no perder el foco.
import { modal } from './settings.js';
import { getLocalStatus, getVerdict, getStatusProbe } from '../core/tgStatus.js';
import { getSenderPoolStats, pingSenderPools } from '../player/tgSenderPool.js';
import { listTaskSnapshots } from './uploadTasks.js';
import { getTelegramAccountType } from '../settings/account.js';
import { revealInSheet } from './sheetScroll.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const REFRESH_MS = 2000;
const COLORS = { ok: '#4ade80', warn: '#fbbf24', bad: '#f87171', info: '#93c5fd', dim: 'rgba(255,255,255,0.6)' };

function ago(ms) {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `hace ${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  return `hace ${Math.round(m / 60)} h`;
}
const hhmmss = t => { const d = new Date(t); return d.toTimeString().slice(0, 8); };
const row = (k, v, color = '') => `<div style="display:flex;justify-content:space-between;gap:1rem;padding:0.18rem 0;"><span style="color:${COLORS.dim};">${esc(k)}</span><span style="text-align:right;${color ? `color:${color};` : 'color:#fff;'}">${v}</span></div>`;

const CARD_STYLE = 'display:block;padding:0.8rem 0.9rem;margin-top:0.6rem;border-radius:8px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);font-size:0.86rem;line-height:1.4;outline:none;';
const card = (id, title) => `<div class="tgs-card" data-focusable tabindex="0" data-card="${id}" style="${CARD_STYLE}"><strong style="display:block;color:#fff;font-size:0.95rem;margin-bottom:0.35rem;">${esc(title)}</strong><div class="tgs-body"></div></div>`;

function getClient() {
  try { return (typeof window !== 'undefined' && window.tg?.getClient?.()) || null; } catch (_) { return null; }
}

// ---------- Bloques ----------
function verdictHtml(st) {
  const v = getVerdict(st);
  const icon = v.level === 'ok' ? '🟢' : v.level === 'warn' ? '🟠' : '🔴';
  return `<div style="font-size:1rem;color:${COLORS[v.level]};font-weight:600;">${icon} ${esc(v.text)}</div>
    <div style="color:${COLORS.dim};margin-top:0.3rem;">Datos desde que se abrió la app (${esc(ago(st.sinceMs).replace('hace ', ''))}). Contadores: últimos 10 min.</div>`;
}

function connectionHtml(st, probe) {
  const client = getClient();
  const connected = probe ? probe.connected : !!client?.connected;
  const local = getTelegramAccountType() === 'premium' ? 'Premium' : 'Normal';
  let premium = 'comprobando…';
  if (probe && probe.premium != null) {
    premium = probe.premium ? 'Premium' : 'Normal (sin Premium)';
    if ((probe.premium ? 'Premium' : 'Normal') !== local) premium += ` · en Ajustes pone «${local}»`;
  }
  const ping = probe?.ping != null ? `${probe.ping} ms` : (probe ? 'sin respuesta' : 'comprobando…');
  const pingColor = probe?.ping == null ? (probe ? COLORS.bad : '') : probe.ping > 1500 ? COLORS.bad : probe.ping > 600 ? COLORS.warn : COLORS.ok;
  const n = probe?.nearest;
  let html = row('Conexión principal', connected ? 'Conectada' : 'Desconectada', connected ? COLORS.ok : COLORS.bad)
    + row('DC de la cuenta', esc(probe?.mainDc ?? client?.session?.dcId ?? '—'))
    + row('Latencia (petición completa)', esc(ping), pingColor)
    + row('Cuenta', esc(premium), probe?.premium === false ? COLORS.warn : '');
  if (n) html += row('País detectado / DC más cercano', `${esc(n.country || '—')} · DC ${esc(n.nearestDc ?? '—')}`);
  if (probe?.exported?.length) html += row('DC de archivos en uso', esc(probe.exported.join(', ')));
  if (probe?.errors?.length) html += `<div style="color:${COLORS.bad};margin-top:0.3rem;">${probe.errors.map(esc).join('<br>')}</div>`;
  return html;
}

function floodHtml(st) {
  const f = st.flood;
  const c = st.counts;
  let html = '';
  if (f.premiumActiveMs > 0) html += row('Reducción de velocidad ACTIVA', `faltan ${Math.ceil(f.premiumActiveMs / 1000)} s`, COLORS.bad);
  if (f.activeMs > 0) {
    html += row('Bloqueo por flood ACTIVO', `faltan ${Math.ceil(f.activeMs / 1000)} s`, COLORS.bad);
  } else {
    html += row('Bloqueo por flood', 'No', COLORS.ok);
  }
  html += row('Esperas FLOOD_WAIT (10 min)', String(c.flood), c.flood ? COLORS.warn : '')
    + row('Esperas cortas automáticas de GramJS (10 min)', String(c.floodSleep), c.floodSleep ? COLORS.warn : '')
    + row('Reducción de velocidad FLOOD_PREMIUM_WAIT (10 min)', String(c.premium), c.premium ? COLORS.bad : '');
  if (f.at) html += row('Última espera', `${f.seconds} s ${f.premium ? '(Premium)' : ''} · ${esc(f.source || '—')} · ${esc(ago(st.now - f.at))}`);
  if (f.total) html += row('Total desde el arranque', `${f.total} esperas · máx. ${f.maxSeconds} s`);
  html += row('Timeouts / reconexiones (10 min)', `${c.timeout} / ${c.reconnect}`, (c.timeout >= 3 || c.reconnect >= 2) ? COLORS.warn : '')
    + row('Cierres de conexión (10 min)', String(c.disconnect))
    + row('Servidor saturado -500/-503 (10 min)', String(c.busy), c.busy ? COLORS.warn : '')
    + row('Otros errores (10 min)', String(c.error), c.error ? COLORS.warn : '');
  if (!st.patched) html += `<div style="color:${COLORS.warn};margin-top:0.3rem;">No se pudo enganchar a los errores de GramJS: las esperas se cuentan solo por los mensajes del log.</div>`;
  return html;
}

function streamHtml(st) {
  const live = st.liveStream;
  if (!st.stream.at && !(live && live.bytesTotal)) return `<span style="color:${COLORS.dim};">No se ha reproducido nada desde Telegram todavía.</span>`;
  const s = st.stream;
  let html = '';
  if (live) {
    html += row('Velocidad (últimos 5 s)', `${esc(live.mBps)} MB/s (${esc(live.mbps)} Mbps)`)
      + row('Latencia por bloque', `${esc(live.latencyMs)} ms`, live.latencyMs > 4000 ? COLORS.bad : live.latencyMs > 2500 ? COLORS.warn : '')
      + row('En vuelo / listo por delante (RAM)', `${esc(live.inflight)} · ${esc(live.aheadMB)} MB`)
      + row('Lag del hilo JS (media / máx.)', `${esc(live.lagMs)} / ${esc(live.lagMaxMs)} ms`, live.lagMaxMs > 1000 ? COLORS.bad : live.lagMs > 120 ? COLORS.warn : '')
      + row('Esperas del reproductor', `${esc(live.starved)} (${esc(live.starvedMs)} ms)`, live.starved ? COLORS.warn : '')
      + row('Errores de bloque', String(live.errors || 0), live.errors ? COLORS.warn : '');
  }
  if (s.at) html += row('Último resumen [stream]', esc(ago(s.ageMs)));
  return html;
}

function poolsHtml(pings) {
  const pools = getSenderPoolStats();
  if (!pools.length) return `<span style="color:${COLORS.dim};">Ninguna abierta ahora (se abren al reproducir y se cierran tras 1 min sin uso).</span>`;
  return pools.map(p => {
    const head = `<div style="color:#fff;margin-top:0.2rem;">DC ${esc(p.dcId)} · ${p.lanes.length} conexiones · latencia media ${esc(p.latencyMs)} ms · respaldos ${esc(p.hedges)} · abierto ${esc(ago(p.ageMs).replace('hace ', ''))}</div>`;
    const lanes = p.lanes.map(l => {
      const ping = pings?.find(x => x.dcId === p.dcId && x.n === l.n);
      const state = l.dead ? ['retirada', COLORS.bad] : l.disconnected ? ['desconectada', COLORS.bad] : l.suspect ? ['sospechosa (timeout)', COLORS.warn] : ['bien', COLORS.ok];
      const pingTxt = ping ? (ping.ms != null ? ` · ping ${ping.ms} ms` : ` · ping falló`) : '';
      return row(`#${l.n}${l.shared ? ' (compartida)' : ''}`, `<span style="color:${state[1]};">${state[0]}</span> · ${l.busy} en curso · ${l.sent} pedidos · ${l.timeouts} timeouts${esc(pingTxt)}`);
    }).join('');
    return head + lanes;
  }).join('');
}

function tasksHtml() {
  const list = listTaskSnapshots().filter(t => ['running', 'paused', 'queued'].includes(t.state));
  if (!list.length) return `<span style="color:${COLORS.dim};">No hay subidas ni descargas en marcha.</span>`;
  const label = { running: 'en marcha', paused: 'en pausa', queued: 'en cola' };
  return list.slice(0, 8).map(t => `<div style="padding:0.25rem 0;border-top:1px solid rgba(255,255,255,0.06);">
      <div style="color:#fff;word-break:break-word;">${esc(t.title)} <span style="color:${COLORS.dim};">· ${label[t.state]} · ${Math.round(t.percent)}%</span></div>
      <div style="color:${COLORS.dim};word-break:break-word;">${esc(t.status)}</div></div>`).join('')
    + (list.length > 8 ? `<div style="color:${COLORS.dim};">…y ${list.length - 8} más</div>` : '');
}

function configHtml(probe) {
  if (!probe) return `<span style="color:${COLORS.dim};">Comprobando…</span>`;
  const cfg = probe.appConfig;
  if (!cfg) return `<span style="color:${COLORS.dim};">Telegram no ha devuelto la configuración.</span>`;
  const keys = Object.keys(cfg);
  let html = '';
  const dl = cfg.upload_premium_speedup_download;
  const ul = cfg.upload_premium_speedup_upload;
  if (dl || ul) {
    html += `<div style="color:#fff;margin-bottom:0.3rem;">Telegram indica que con Premium la descarga va hasta ×${esc(dl ?? '?')} y la subida ×${esc(ul ?? '?')} más rápido.`
      + (probe.premium === false ? ' Tu cuenta no es Premium: Telegram puede bajar la velocidad sin avisar (solo a veces responde FLOOD_PREMIUM_WAIT).' : '') + '</div>';
  }
  html += keys.length ? keys.map(k => row(k, esc(JSON.stringify(cfg[k])))).join('') : `<span style="color:${COLORS.dim};">Sin valores de velocidad en la configuración.</span>`;
  return html;
}

function engineHtml(st) {
  const i = st.info;
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || '—';
  const mem = (typeof navigator !== 'undefined' && navigator.deviceMemory) ? `${navigator.deviceMemory} GB` : '—';
  return row('GramJS', esc(i.gramjs || '—'))
    + row('Transporte', esc(i.fastCrypto || '—'))
    + row('Descifrado', esc(i.igeWorkers || '—'))
    + row('Núcleos / memoria del equipo', `${esc(cores)} · ${esc(mem)}`);
}

function eventsHtml(st) {
  if (!st.events.length) return `<span style="color:${COLORS.dim};">Nada destacable todavía.</span>`;
  const color = { error: COLORS.bad, warn: COLORS.warn, info: COLORS.dim };
  return st.events.slice(0, 25).map(e => `<div style="padding:0.15rem 0;word-break:break-word;"><span style="color:${COLORS.dim};">${hhmmss(e.t)}</span> <span style="color:${color[e.level] || '#fff'};">${esc(e.text)}</span></div>`).join('');
}

// ---------- Ventana ----------
function ensureStyle() {
  if (document.getElementById('tgs-style')) return;
  const st = document.createElement('style');
  st.id = 'tgs-style';
  st.textContent = '.tgs-card:focus,.tgs-card:focus-visible{border-color:#60a5fa !important;box-shadow:0 0 0 2px #60a5fa;}';
  document.head.append(st);
}

export function showTelegramStatus() {
  ensureStyle();
  let timer = null;
  let probe = null;
  let pings = null;
  let probing = false;

  const { overlay } = modal('Estado Telegram', `
    <div class="tgs" style="min-width:min(560px,92vw);">
      ${card('verdict', 'Resumen')}
      <div style="display:flex;gap:0.6rem;flex-wrap:wrap;margin-top:0.7rem;">
        <button type="button" class="btn" data-focusable id="tgs-probe">Comprobar ahora</button>
      </div>
      ${card('conn', 'Conexión y cuenta')}
      ${card('flood', 'Flood, límites y errores')}
      ${card('stream', 'Reproducción (descarga en streaming)')}
      ${card('pools', 'Conexiones de descarga en paralelo')}
      ${card('tasks', 'Subidas y descargas')}
      ${card('config', 'Configuración de Telegram (velocidad)')}
      ${card('engine', 'Motor')}
      ${card('events', 'Últimos eventos')}
    </div>
  `, 'Información en vivo de la conexión con Telegram', () => { clearInterval(timer); timer = null; });

  const body = id => overlay.querySelector(`[data-card="${id}"] .tgs-body`);
  const set = (id, html) => { const el = body(id); if (el && el.innerHTML !== html) el.innerHTML = html; };

  function paint() {
    if (!document.body.contains(overlay)) { clearInterval(timer); return; }
    const st = getLocalStatus();
    set('verdict', verdictHtml(st));
    set('conn', connectionHtml(st, probe));
    set('flood', floodHtml(st));
    set('stream', streamHtml(st));
    set('pools', poolsHtml(pings));
    set('tasks', tasksHtml());
    set('config', configHtml(probe));
    set('engine', engineHtml(st));
    set('events', eventsHtml(st));
  }

  const probeBtn = overlay.querySelector('#tgs-probe');
  async function runProbe() {
    if (probing) return;
    probing = true;
    probeBtn.disabled = true;
    probeBtn.textContent = 'Comprobando…';
    try {
      const client = getClient();
      [probe, pings] = await Promise.all([
        getStatusProbe(client),
        pingSenderPools().catch(() => null),
      ]);
    } catch (err) {
      probe = { connected: false, errors: [String(err?.message || err)] };
    } finally {
      probing = false;
      probeBtn.disabled = false;
      probeBtn.textContent = 'Comprobar ahora';
      paint();
    }
  }
  probeBtn.onclick = runProbe;

  // Con el mando, el bloque enfocado se mantiene visible al bajar por la ventana.
  overlay.querySelectorAll('.tgs-card').forEach(el => el.addEventListener('focus', () => {
    try { revealInSheet(el, { root: overlay }); } catch (_) { el.scrollIntoView?.({ block: 'nearest' }); }
  }));

  paint();
  timer = setInterval(paint, REFRESH_MS);
  runProbe();
  return overlay;
}
