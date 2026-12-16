// src/core/tgStatus.js
// «Estado Telegram»: recoge en un solo sitio lo que está pasando con Telegram para poder verlo en
// Ajustes > Desarrollador > Estado Telegram (ui/tgStatusView.js).
//
// De dónde salen los datos (sin tocar el resto de módulos):
//  1. Errores RPC de GramJS: se sustituyen las clases de FLOOD_WAIT_X y FLOOD_PREMIUM_WAIT_X del mapa
//     interno de GramJS (errors.rpcErrorRe) por subclases que avisan al crearse. Así se registran TODAS
//     las esperas, también las cortas que GramJS espera solo dentro de invoke() sin lanzar el error
//     (floodSleepThreshold), y se distingue la reducción de velocidad de cuentas no Premium
//     (FLOOD_PREMIUM_WAIT), que GramJS convierte en un FLOOD_WAIT normal y se perdía.
//  2. La consola: timeouts, reconexiones, «servidor ocupado» (-500/-503), resúmenes [stream] de
//     velocidad y los avisos de tgSenderPool / tgDownloadPool. Se lee el texto, no se cambia nada.
//  3. Consultas puntuales al abrir la ventana (getStatusProbe): latencia real, DC, Premium y los
//     valores de la configuración de la app de Telegram sobre velocidad Premium.
//
// Todo es memoria local (nada se guarda ni se envía). Coste: una comprobación con una expresión
// regular por línea de consola.
import { Api, errors } from 'telegram';

const MAX_EVENTS = 80;
const WINDOW_MS = 10 * 60 * 1000;      // contadores de los últimos 10 minutos

const startedAt = Date.now();
const events = [];                      // { t, kind, level, text }
const counters = [];                    // { t, kind }
const flood = { until: 0, seconds: 0, at: 0, source: '', premium: false, total: 0, premiumTotal: 0, premiumAt: 0, premiumSeconds: 0, premiumUntil: 0, maxSeconds: 0 };
const stream = { at: 0, line: '', mBps: 0, latencyMs: 0, lagMs: 0, lagMaxMs: 0 };
const info = { fastCrypto: '', igeWorkers: '', gramjs: '', poolLines: {} };
let installed = false;
let patched = false;                    // true si se sustituyeron las clases de FLOOD de GramJS

const short = (s, n = 220) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

function pushEvent(kind, level, text) {
  const t = Date.now();
  events.push({ t, kind, level, text: short(text) });
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  counters.push({ t, kind });
  const cut = t - WINDOW_MS;
  while (counters.length && counters[0].t < cut) counters.shift();
}

/** Anota una espera pedida por Telegram (FLOOD_WAIT / FLOOD_PREMIUM_WAIT / SLOWMODE). */
export function noteFloodWait(seconds, { source = '', premium = false } = {}) {
  const s = Number(seconds) || 0;
  if (s <= 0) return;
  const t = Date.now();
  flood.total++;
  flood.at = t;
  flood.seconds = s;
  flood.source = source || '';
  flood.premium = !!premium;
  flood.maxSeconds = Math.max(flood.maxSeconds, s);
  flood.until = Math.max(flood.until, t + s * 1000);
  if (premium) { flood.premiumTotal++; flood.premiumAt = t; flood.premiumSeconds = s; flood.premiumUntil = Math.max(flood.premiumUntil, t + s * 1000); }
  pushEvent(premium ? 'premium' : 'flood', 'warn',
    premium
      ? `Reducción de velocidad (FLOOD_PREMIUM_WAIT ${s} s)${source ? ` en ${source}` : ''}`
      : `Espera por flood (FLOOD_WAIT ${s} s)${source ? ` en ${source}` : ''}`);
}

/** Cualquier módulo puede apuntar un evento propio. */
export function noteTgEvent(kind, text, level = 'info') { pushEvent(kind, level, text); }

// ---------- 1. Errores RPC de GramJS ----------
function patchGramJsErrors() {
  try {
    const map = errors?.rpcErrorRe;
    const Base = errors?.FloodWaitError;
    if (!(map instanceof Map) || typeof Base !== 'function') return false;
    const make = (premium) => class extends Base {
      constructor(args) {
        super(args);
        if (premium) {
          this.premiumWait = true;
          // Se conserva «A wait of N seconds is required» para el código que ya lo interpreta.
          this.message = `A wait of ${this.seconds} seconds is required [FLOOD_PREMIUM_WAIT]${errors.RPCError?._fmtRequest?.(args?.request) || ''}`;
        }
        try { noteFloodWait(this.seconds, { source: args?.request?.className || '', premium }); } catch (_) {}
      }
    };
    let done = 0;
    for (const key of [...map.keys()]) {
      const src = String(key?.source || '');
      if (src === 'FLOOD_WAIT_(\\d+)') { map.delete(key); map.set(key, make(false)); done++; }
      else if (src === 'FLOOD_PREMIUM_WAIT_(\\d+)') { map.delete(key); map.set(key, make(true)); done++; }
    }
    return done > 0;
  } catch (_) {
    return false;
  }
}

// ---------- 2. Consola ----------
const QUICK_RE = /flood|wait|timeout|reconect|reconnect|rehace|disconnect|closed|cerr|workers running|-50[03]|\[stream\]|tgSenderPool|fastCrypto|igeWorkers|gramJS version|AUTH_KEY|SESSION_|no responde|error/i;

function parseLine(level, text) {
  if (!text || !QUICK_RE.test(text)) return;
  let m;
  if ((m = /\[stream\] ([\d.]+) MB\/s.*?latencia (\d+) ms.*?lag JS (\d+)\/(\d+) ms/.exec(text))) {
    stream.at = Date.now(); stream.line = short(text, 260);
    stream.mBps = Number(m[1]); stream.latencyMs = Number(m[2]); stream.lagMs = Number(m[3]); stream.lagMaxMs = Number(m[4]);
    return;
  }
  if (/\[fastCrypto\]/.test(text)) { info.fastCrypto = short(text.replace(/^.*\[fastCrypto\]\s*/, ''), 120); return; }
  if (/\[igeWorkers\]/.test(text)) { info.igeWorkers = short(text.replace(/^.*\[igeWorkers\]\s*/, ''), 120); return; }
  if ((m = /Running gramJS version ([\d.]+)/.exec(text))) { info.gramjs = m[1]; return; }
  if ((m = /\[tgSenderPool\] DC (\d+): (\d+) conexiones/.exec(text))) { info.poolLines[m[1]] = { at: Date.now(), lanes: Number(m[2]) }; return; }
  // Las esperas ya las cuentan los errores de GramJS; aquí solo si el parche no está activo.
  if (/Sleeping for (\d+)s on flood wait/.test(text)) { pushEvent('floodsleep', 'info', text.replace(/^.*\[INFO\] - \[?/, '').replace(/\].*$/, '')); return; }
  if (!patched && (m = /FLOOD_(PREMIUM_)?WAIT_(\d+)|wait of (\d+) seconds|pide esperar (\d+) s/i.exec(text))) {
    noteFloodWait(Number(m[2] || m[3] || m[4]), { premium: !!m[1] });
    return;
  }
  if (/flood/i.test(text) && /wait|esper/i.test(text)) return;
  if (/AUTH_KEY_(UNREGISTERED|INVALID|DUPLICATED)|SESSION_REVOKED|SESSION_EXPIRED/.test(text)) { pushEvent('auth', 'error', text); return; }
  if (/No workers running|-50[03]\b/i.test(text)) { pushEvent('busy', 'warn', text); return; }
  if (/se rehace la conexi|reconectando|Conexión perdida|Reconnect|no responde/i.test(text)) { pushEvent('reconnect', 'warn', text); return; }
  if (/Timeout/i.test(text) && level !== 'info') { pushEvent('timeout', 'warn', text); return; }
  if (/connection closed|Disconnecting/i.test(text)) { pushEvent('disconnect', 'info', text.replace(/%c|color : #[0-9a-f]+/gi, '').trim()); return; }
  if (/tgSenderPool/.test(text) && level !== 'info') { pushEvent('pool', 'warn', text); return; }
  if (level === 'error' && /telegram|tg|rpc/i.test(text)) pushEvent('error', 'error', text);
}

function argText(a) {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return `${a.name}: ${a.message}`;
  if (a && typeof a === 'object' && (a.message || a.errorMessage)) return String(a.errorMessage || a.message);
  return '';
}

function hookConsoleForStatus() {
  if (typeof console === 'undefined') return;
  for (const [name, level] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error']]) {
    const orig = console[name];
    if (typeof orig !== 'function' || orig.__tgStatus) continue;
    const wrapped = function (...args) {
      try { parseLine(level, args.map(argText).join(' ').slice(0, 600)); } catch (_) {}
      return orig.apply(this, args);
    };
    wrapped.__tgStatus = true;
    console[name] = wrapped;
  }
}

/** Se llama una vez al cargar core/telegram.js. */
export function installTgStatus() {
  if (installed) return;
  installed = true;
  patched = patchGramJsErrors();
  hookConsoleForStatus();
}

// ---------- Resumen local (instantáneo) ----------
const countKind = (kinds, ms = WINDOW_MS) => {
  const cut = Date.now() - ms;
  return counters.filter(c => c.t >= cut && kinds.includes(c.kind)).length;
};

export function getLocalStatus() {
  const t = Date.now();
  return {
    now: t,
    sinceMs: t - startedAt,
    patched,
    flood: { ...flood, activeMs: Math.max(0, flood.until - t), premiumActiveMs: Math.max(0, flood.premiumUntil - t) },
    counts: {
      flood: countKind(['flood']),
      premium: countKind(['premium']),
      floodSleep: countKind(['floodsleep']),
      timeout: countKind(['timeout']),
      reconnect: countKind(['reconnect']),
      disconnect: countKind(['disconnect']),
      busy: countKind(['busy']),
      error: countKind(['error', 'auth', 'pool']),
    },
    stream: { ...stream, ageMs: stream.at ? t - stream.at : null },
    liveStream: (typeof window !== 'undefined' && window.__tgStreamStats) ? { ...window.__tgStreamStats } : null,
    info: { ...info, poolLines: { ...info.poolLines } },
    events: events.slice(-40).reverse(),
  };
}

/** Veredicto corto para la cabecera: { level: 'ok'|'warn'|'bad', text }. */
export function getVerdict(st = getLocalStatus()) {
  if (st.flood.premiumActiveMs > 0) {
    return { level: 'bad', text: `Telegram está limitando la velocidad (FLOOD_PREMIUM_WAIT): faltan ${Math.ceil(st.flood.premiumActiveMs / 1000)} s` };
  }
  if (st.flood.activeMs > 0) {
    return { level: 'bad', text: `Bloqueo por flood activo: faltan ${Math.ceil(st.flood.activeMs / 1000)} s` };
  }
  const c = st.counts;
  if (c.premium > 0) return { level: 'warn', text: `Telegram ha reducido la velocidad ${c.premium} ${c.premium === 1 ? 'vez' : 'veces'} en 10 min (cuenta no Premium)` };
  if (c.flood + c.floodSleep >= 3) return { level: 'warn', text: `Muchas esperas por flood en 10 min (${c.flood + c.floodSleep})` };
  if (c.busy > 0) return { level: 'warn', text: `Servidores de Telegram saturados (${c.busy} avisos -500/-503 en 10 min)` };
  if (c.timeout >= 3 || c.reconnect >= 2) return { level: 'warn', text: `Conexión inestable: ${c.timeout} timeouts y ${c.reconnect} reconexiones en 10 min` };
  return { level: 'ok', text: 'Sin bloqueos ni esperas en los últimos 10 minutos' };
}

// ---------- 3. Consultas puntuales ----------
function jsonValue(v) {
  if (!v) return null;
  switch (v.className) {
    case 'JsonObject': { const o = {}; for (const kv of v.value || []) o[kv.key] = jsonValue(kv.value); return o; }
    case 'JsonArray': return (v.value || []).map(jsonValue);
    case 'JsonNull': return null;
    default: return v.value;
  }
}

function timed(promise, ms) {
  let timer;
  const t0 = performance.now();
  const to = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Timeout')), ms); });
  return Promise.race([promise, to]).then(v => ({ v, ms: Math.round(performance.now() - t0) })).finally(() => clearTimeout(timer));
}

let meCache = null;
let appCfgCache = null;

/**
 * Pregunta a Telegram: latencia de la conexión principal, DC, país, si la cuenta es Premium y los
 * parámetros de velocidad Premium. Cada consulta tiene límite de 8 s; un fallo no impide las demás.
 */
export async function getStatusProbe(client) {
  const out = { connected: false, mainDc: null, ping: null, nearest: null, premium: null, appConfig: null, exported: [], errors: [] };
  if (!client) { out.errors.push('Cliente de Telegram no iniciado'); return out; }
  try { out.connected = !!client.connected; } catch (_) {}
  try { out.mainDc = client.session?.dcId ?? null; } catch (_) {}
  try { out.exported = [...(client._exportedSenderPromises?.keys?.() || [])].map(Number).filter(Boolean); } catch (_) {}
  const runs = [
    (async () => {
      const { v, ms } = await timed(client.invoke(new Api.help.GetNearestDc()), 8000);
      out.ping = ms;
      out.nearest = { country: v?.country || '', thisDc: v?.thisDc ?? null, nearestDc: v?.nearestDc ?? null };
    })().catch(e => { out.errors.push(`Latencia: ${e?.errorMessage || e?.message || e}`); }),
    (async () => {
      if (!meCache || Date.now() - meCache.at > 5 * 60000) {
        const { v } = await timed(client.getMe(), 8000);
        meCache = { at: Date.now(), premium: !!v?.premium };
      }
      out.premium = meCache.premium;
    })().catch(e => { out.errors.push(`Cuenta: ${e?.errorMessage || e?.message || e}`); }),
    (async () => {
      if (!appCfgCache || Date.now() - appCfgCache.at > 30 * 60000) {
        const { v } = await timed(client.invoke(new Api.help.GetAppConfig({ hash: 0 })), 8000);
        const cfg = jsonValue(v?.config) || {};
        const pick = {};
        for (const [k, val] of Object.entries(cfg)) {
          if (/speedup|upload_max_fileparts|premium_.*(download|upload)|file_size/i.test(k)) pick[k] = val;
        }
        appCfgCache = { at: Date.now(), cfg: pick };
      }
      out.appConfig = appCfgCache.cfg;
    })().catch(e => { out.errors.push(`Configuración: ${e?.errorMessage || e?.message || e}`); }),
  ];
  await Promise.all(runs);
  return out;
}
