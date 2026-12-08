// src/ui/episodeCopies.js
// Copias repetidas de un mismo episodio (mismo T/E) en un canal externo.
// Agrupa las copias, elige la de mejor calidad y genera el bloque del modal de envío
// para que el usuario pueda cambiar la copia elegida o enviar todas.
import { esc, formatBytes } from './forwardHelpers.js';

export const ALL_COPIES = '__all__';

export function fileKeyOf(f, idx = 0) {
  return f.key || `${f.channelId || f.channel?.id}:${f.messageId}` || `ep_${idx}`;
}

export function episodeKeyOf(f) {
  return `${Number(f.season) || 1}x${Number(f.episode) || 1}`;
}

function nameOf(f) {
  return String(f.captionFileName || f.fileName || f.filename || f.label || '');
}

/** Resolución detectada en el nombre (o en los datos del vídeo si existen). */
export function resolutionOf(f) {
  const n = nameOf(f);
  if (/\b(2160p|4k|uhd)\b/i.test(n)) return 2160;
  const m = n.match(/\b(1080|720|576|480|360)p\b/i);
  if (m) return Number(m[1]);
  const h = Number(f.h || f.height || f.videoHeight || 0);
  return Number.isFinite(h) && h > 0 ? h : 0;
}

export function isDualCopy(f) {
  return /\b(dual|multi)\b/i.test(nameOf(f));
}

/** Orden de calidad: resolución, luego Dual, luego tamaño. */
function compareQuality(a, b) {
  const r = resolutionOf(b) - resolutionOf(a);
  if (r) return r;
  const d = Number(isDualCopy(b)) - Number(isDualCopy(a));
  if (d) return d;
  return (Number(b.size) || 0) - (Number(a.size) || 0);
}

export function copyLabel(f) {
  const res = resolutionOf(f);
  const tags = [res >= 2160 ? '4K' : (res ? `${res}p` : 'Calidad ?')];
  if (isDualCopy(f)) tags.push('Dual');
  tags.push(formatBytes(f.size));
  return `${tags.join(' · ')} — ${nameOf(f) || `mensaje ${f.messageId}`}`;
}

/**
 * Deja una copia por episodio (la mejor) y devuelve los grupos con más de una copia.
 * files: ya con season/episode calculados y ordenados.
 */
export function groupEpisodeCopies(files) {
  const groups = new Map();
  for (const f of files) {
    const k = episodeKeyOf(f);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  const unique = [];
  const duplicates = new Map();
  const seen = new Set();
  for (const f of files) {
    const k = episodeKeyOf(f);
    if (seen.has(k)) continue;
    seen.add(k);
    const copies = [...groups.get(k)].sort(compareQuality);
    unique.push(copies[0]);
    if (copies.length > 1) duplicates.set(k, copies);
  }
  return { unique, duplicates };
}

/** Bloque HTML con un selector por episodio repetido. */
export function renderCopiesSection(duplicates) {
  if (!duplicates?.size) return '';
  const extra = [...duplicates.values()].reduce((acc, c) => acc + c.length - 1, 0);
  const rows = [...duplicates.entries()].map(([k, copies]) => {
    const [s, e] = k.split('x');
    const opts = copies.map((c, i) => `<option value="${esc(fileKeyOf(c, i))}" ${i === 0 ? 'selected' : ''}>${esc(copyLabel(c))}</option>`).join('');
    return `
      <label style="display:block;margin-top:0.55rem;">
        <span style="display:block;font-size:0.8rem;color:#cbd5e1;margin-bottom:0.25rem;">T${esc(s)}E${esc(String(e).padStart(2, '0'))} · ${copies.length} copias</span>
        <select class="episode-copy-select" data-ep="${esc(k)}" data-focusable tabindex="0" style="width:100%;background:#0f172a;border:1px solid rgba(255,255,255,0.22);border-radius:6px;padding:0.45rem 0.7rem;color:#fff;font-size:0.84rem;outline:none;box-sizing:border-box;">
          ${opts}
          <option value="${ALL_COPIES}">Enviar todas las copias (${copies.length})</option>
        </select>
      </label>`;
  }).join('');
  return `
    <div id="episode-copies-container" style="background:rgba(56,189,248,0.06);border:1px solid rgba(56,189,248,0.25);border-radius:8px;padding:0.85rem 1rem;margin-bottom:1.2rem;font-size:0.88rem;">
      <button type="button" id="episode-copies-toggle" data-focusable tabindex="0" style="width:100%;display:flex;justify-content:space-between;align-items:center;background:transparent;border:none;color:#fff;cursor:pointer;padding:0;font:inherit;text-align:left;">
        <span><strong>${duplicates.size} episodio${duplicates.size > 1 ? 's' : ''} con copias repetidas</strong><br><span style="color:#94a3b8;font-size:0.78rem;">Se enviará solo la mejor copia de cada uno (${extra} copia${extra > 1 ? 's' : ''} sin enviar). Despliega para cambiarla.</span></span>
        <span id="episode-copies-arrow" style="color:#38bdf8;">▼</span>
      </button>
      <div id="episode-copies-list" style="display:none;max-height:32vh;overflow:auto;margin-top:0.3rem;">${rows}</div>
    </div>`;
}

/** Activa el desplegable del bloque. */
export function bindCopiesSection(root) {
  const toggle = root.querySelector('#episode-copies-toggle');
  const list = root.querySelector('#episode-copies-list');
  const arrow = root.querySelector('#episode-copies-arrow');
  toggle?.addEventListener('click', () => {
    const open = list.style.display === 'none';
    list.style.display = open ? 'block' : 'none';
    if (arrow) arrow.textContent = open ? '▲' : '▼';
  });
}

/** Sustituye cada episodio repetido por la copia elegida (o por todas). */
export function applyCopySelection(root, files, duplicates) {
  if (!duplicates?.size) return files;
  const choice = new Map();
  root.querySelectorAll('.episode-copy-select').forEach(sel => choice.set(sel.dataset.ep, sel.value));
  const out = [];
  for (const f of files) {
    const k = episodeKeyOf(f);
    const copies = duplicates.get(k);
    if (!copies) { out.push(f); continue; }
    const val = choice.get(k);
    if (val === ALL_COPIES) { out.push(...copies); continue; }
    out.push(copies.find((c, i) => fileKeyOf(c, i) === val) || f);
  }
  return out;
}
