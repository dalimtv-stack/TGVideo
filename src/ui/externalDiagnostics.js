// src/ui/externalDiagnostics.js
// Diagnóstico de identificación de canales externos: exporta en un JSON por qué cada archivo
// acabó en cada ficha (nombre, caption, TMDB, origen de la identificación y grupo asignado).
// Solo lee datos: no cambia identificaciones, caché ni Telegram.
import { getOverride, getOverrideByTmdbId } from '../metadata/overrides.js';
import { extractTitleAndYear, extractTitlesFromCaption, metadataMatchesNames, isGenreOnlyLine } from '../metadata/tmdb.js';
import { parseEpisode, identifiedMediaKind, detectTrailingSeriesMap, getTrailingSeriesForFile, detectNumberedSeriesMap, getNumberedSeriesForFile } from '../library/parse.js';
import { seriesNameFromFile, isGenericFileName } from '../library/titles.js';

// ── Registro de avisos de consola relacionados con identificación (últimos 1500) ──
const LOG_MAX = 1500;
const LOG_RE = /\[(?:tmdb|externos|externalsView|admin|bulk-identify|metadata|overrides|library)/i;
const logBuffer = [];
let consoleHooked = false;

function stringifyArg(a) {
  if (a instanceof Error) return `${a.name}: ${a.message}`;
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a).slice(0, 500); } catch (_) { return String(a); }
}

export function installIdentificationLogCapture() {
  if (consoleHooked || typeof console === 'undefined') return;
  consoleHooked = true;
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level]?.bind(console);
    if (!orig) continue;
    console[level] = (...args) => {
      try {
        const text = args.map(stringifyArg).join(' ');
        if (LOG_RE.test(text)) {
          logBuffer.push({ t: new Date().toISOString(), level, text: text.slice(0, 800) });
          if (logBuffer.length > LOG_MAX) logBuffer.splice(0, logBuffer.length - LOG_MAX);
        }
      } catch (_) {}
      orig(...args);
    };
  }
}

const cut = (s, n = 400) => {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n)}…` : str;
};

function metaSummary(meta) {
  if (!meta || typeof meta !== 'object') return null;
  return {
    id: meta.id ?? null,
    name: meta.name || meta.title || null,
    original: meta.original_name || meta.original_title || meta.originalTitle || null,
    year: meta.year || String(meta.date || meta.release_date || meta.first_air_date || '').slice(0, 4) || null,
    type: meta.type || meta.media_type || meta.mediaType || meta.tipo || null,
    kind: identifiedMediaKind(meta),
    fromCaption: Boolean(meta.fromCaption),
    manual: Boolean(meta.manual || meta.isManual),
    hasPoster: Boolean(meta.poster),
  };
}

function fileNames(f) {
  const fileTitle = extractTitleAndYear(f.captionFileName || f.fileName || f.label || '');
  const capTitles = extractTitlesFromCaption(f.rawCaption || f.caption || '');
  return { fileTitle, capTitles };
}

/** Reproduce el orden de búsqueda de resolveExternalMetadata para saber de DÓNDE sale la identificación. */
function traceMetadataSource(title, virtualId, metadataMap) {
  const rawVirtualId = String(virtualId || '').replace(/^ext-/, '');
  const files = title.archivos || [];
  const idStr = String(title.id || '');
  const idRaw = idStr.replace(/^ext-/, '');
  const hits = [];
  const tryOv = (key, label) => {
    if (!key) return;
    const v = getOverride(key);
    if (v) hits.push({ source: 'override', via: label, key, meta: metaSummary(v) });
  };
  const tryMap = (key, label) => {
    if (!key || !metadataMap) return;
    const v = metadataMap[key];
    if (v) hits.push({ source: 'metadataMap', via: label, key, meta: metaSummary(v) });
  };
  tryOv(idStr, 'título'); if (idRaw !== idStr) tryOv(idRaw, 'título sin ext-');
  for (const f of files.slice(0, 50)) {
    tryOv(f.key, `archivo ${f.messageId}`);
    if (f.messageId) {
      tryOv(`${virtualId}:${f.messageId}`, `archivo ${f.messageId}`);
      if (rawVirtualId !== String(virtualId)) tryOv(`${rawVirtualId}:${f.messageId}`, `archivo ${f.messageId}`);
    }
  }
  const tmdbIds = [...new Set([title.tmdbId, ...files.map(f => f.tmdbId)].filter(Boolean).map(String))];
  for (const id of tmdbIds) {
    const v = getOverrideByTmdbId(id);
    if (v) hits.push({ source: 'override', via: `por TMDB ID ${id}`, key: `tmdb:${id}`, meta: metaSummary(v) });
  }
  tryMap(idStr, 'título'); if (idRaw !== idStr) tryMap(idRaw, 'título sin ext-');
  for (const id of tmdbIds) { tryMap(`tmdb_${id}`, `por TMDB ID ${id}`); tryMap(id, `por TMDB ID ${id}`); }
  for (const f of files.slice(0, 50)) {
    tryMap(f.key, `archivo ${f.messageId}`);
    if (f.messageId) tryMap(`${virtualId}:${f.messageId}`, `archivo ${f.messageId}`);
  }
  const embedded = files.filter(f => f.metadata).slice(0, 5).map(f => ({ source: 'archivo.metadata', via: `archivo ${f.messageId}`, meta: metaSummary(f.metadata) }));
  // Agrupar coincidencias iguales (misma fuente e identificación) para no repetirlas por cada archivo
  const dedup = new Map();
  for (const h of hits) {
    const k = `${h.source}|${h.meta?.id}|${h.meta?.name}|${h.meta?.kind}`;
    if (!dedup.has(k)) dedup.set(k, { ...h, count: 1 });
    else dedup.get(k).count++;
  }
  return { hits: [...dedup.values()].slice(0, 8), embedded: embedded.slice(0, 2) };
}

function suspicionsFor(title, category) {
  const out = [];
  const files = title.archivos || [];
  const meta = title.metadata;
  const metaName = meta?.name || meta?.title || title.nombre || '';
  if (/pel[ií]culas?/i.test(category) && title.tipo === 'serie') out.push('serie dentro de canal de Películas');
  if (metaName && isGenreOnlyLine(metaName)) out.push('el nombre identificado es solo un género');
  const names = [];
  for (const f of files.slice(0, 30)) {
    const { fileTitle, capTitles } = fileNames(f);
    if (fileTitle.title && !isGenericFileName(fileTitle.title)) names.push(fileTitle.title);
    if (capTitles[0]?.title) names.push(capTitles[0].title);
  }
  if (meta && names.length && !metadataMatchesNames(meta, names)) out.push('la identificación no se parece a ningún nombre de archivo/caption');
  if (files.length > 1) {
    const distinct = new Set(files.map(f => (extractTitleAndYear(f.captionFileName || f.fileName || f.label || '').title || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean));
    if (title.tipo === 'pelicula' && distinct.size > 1) out.push(`película con ${distinct.size} nombres de archivo distintos`);
    if (title.tipo === 'serie' && !files.some(f => Number(f.episode) > 0 && parseEpisode(f.captionFileName || f.fileName || f.label || '').episode > 0)) out.push('serie cuyos archivos no tienen número de episodio en el nombre');
  }
  return out;
}

function describeFile(f, fileToTitle, trailingMap, numberedMap) {
  const name = f.captionFileName || f.fileName || f.label || '';
  const { fileTitle, capTitles } = fileNames(f);
  const epFile = parseEpisode(name);
  const epCap = parseEpisode(f.rawCaption || f.caption || '');
  const t = fileToTitle.get(f) || null;
  return {
    messageId: f.messageId ?? null,
    key: f.key || null,
    fileName: f.fileName || null,
    captionFileName: f.captionFileName || null,
    label: f.label || null,
    caption: cut(f.rawCaption || f.caption || ''),
    size: f.size || null,
    date: f.date || null,
    captionTmdbId: f.tmdbId || null,
    captionImdbId: f.imdbId || null,
    mediaType: f.mediaType || null,
    season: f.season ?? null,
    episode: f.episode ?? null,
    identifiedAsMovie: Boolean(f.identifiedAsMovie),
    parsed: {
      fileTitle: fileTitle.title || null,
      fileYear: fileTitle.year || null,
      isGenericName: isGenericFileName(fileTitle.title || name),
      captionTitles: capTitles.slice(0, 4),
      episodeFromName: epFile.episode > 0 ? { s: epFile.season, e: epFile.episode } : null,
      episodeFromCaption: epCap.episode > 0 ? { s: epCap.season, e: epCap.episode } : null,
      trailingSeries: getTrailingSeriesForFile(name, trailingMap)?.candidate || null,
      numberedSeries: getNumberedSeriesForFile(name, numberedMap)?.candidate || null,
      seriesNameFromFile: seriesNameFromFile(name) || null,
    },
    fileMetadata: metaSummary(f.metadata),
    seriesMove: f.seriesMove || null,
    assignedTitle: t ? { id: String(t.id), tipo: t.tipo, nombre: t.nombre, tmdbId: t.tmdbId || null, files: (t.archivos || []).length } : null,
  };
}

function describeTitles(titles, virtualId, metadataMap, category) {
  return (titles || []).map(t => ({
    id: String(t.id),
    tipo: t.tipo,
    nombre: t.nombre,
    yearHint: t.yearHint || null,
    tmdbId: t.tmdbId || null,
    isUnknownSeries: Boolean(t.isUnknownSeries),
    metadata: metaSummary(t.metadata),
    filesCount: (t.archivos || []).length,
    fileMessageIds: (t.archivos || []).slice(0, 300).map(f => f.messageId),
    fileNames: (t.archivos || []).slice(0, 40).map(f => f.captionFileName || f.fileName || f.label || ''),
    suspicions: suspicionsFor(t, category),
    metadataSource: traceMetadataSource(t, virtualId, metadataMap),
  }));
}

/**
 * Genera el objeto de diagnóstico.
 * @param {object} p
 * @param {object} p.channel  Registro del canal externo.
 * @param {Array}  p.files    Archivos detectados (ext_files_*).
 * @param {Array}  p.builtTitles   Títulos reconstruidos ahora desde los archivos.
 * @param {Array}  p.shownTitles   Títulos que la app tiene en memoria (pueden estar enriquecidos por TMDB).
 * @param {object} p.metadataMap   library_v2.metadataMap
 */
export function buildIdentificationDiagnostics({ channel, files = [], builtTitles = [], shownTitles = [], metadataMap = {}, appVersion = null }) {
  const virtualId = String(channel?.id ?? channel?.channelId ?? '');
  const category = channel?.category || 'Películas';
  const trailingMap = detectTrailingSeriesMap(files);
  const numberedMap = detectNumberedSeriesMap(files);
  const fileToTitle = new Map();
  const byMsg = new Map();
  for (const t of (shownTitles.length ? shownTitles : builtTitles)) {
    for (const f of (t.archivos || [])) { fileToTitle.set(f, t); if (f.messageId != null) byMsg.set(String(f.messageId), t); }
  }
  for (const f of files) if (!fileToTitle.has(f) && byMsg.has(String(f.messageId))) fileToTitle.set(f, byMsg.get(String(f.messageId)));

  const shown = describeTitles(shownTitles, virtualId, metadataMap, category);
  const built = describeTitles(builtTitles, virtualId, metadataMap, category);
  const ref = shown.length ? shown : built;
  const grouped = ref.filter(t => t.filesCount > 1).sort((a, b) => b.filesCount - a.filesCount);
  const suspicious = ref.filter(t => t.suspicions.length);

  // Identificaciones TMDB compartidas por varias fichas (otra forma de "agrupar")
  const tmdbUse = new Map();
  for (const t of ref) {
    const id = t.metadata?.id || t.tmdbId;
    if (!id) continue;
    const k = `${t.metadata?.kind || t.tipo}:${id}`;
    if (!tmdbUse.has(k)) tmdbUse.set(k, { tmdb: k, name: t.metadata?.name || t.nombre, titles: [] });
    tmdbUse.get(k).titles.push({ id: t.id, nombre: t.nombre, files: t.filesCount });
  }
  const sharedTmdb = [...tmdbUse.values()].filter(x => x.titles.length > 1).sort((a, b) => b.titles.length - a.titles.length);

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  return {
    kind: 'tgvideo-identification-diagnostics',
    version: 1,
    generatedAt: new Date().toISOString(),
    appVersion,
    platform: ua,
    channel: {
      id: virtualId,
      title: channel?.title || channel?.name || null,
      groupName: channel?.groupName || channel?.group || null,
      category,
      isTopic: Boolean(channel?.isTopic),
    },
    summary: {
      files: files.length,
      shownTitles: shown.length,
      builtTitles: built.length,
      titlesWithSeveralFiles: grouped.length,
      biggestGroups: grouped.slice(0, 25).map(t => ({ id: t.id, tipo: t.tipo, nombre: t.nombre, files: t.filesCount, tmdb: t.metadata?.id || t.tmdbId || null })),
      suspiciousTitles: suspicious.length,
      tmdbSharedBySeveralTitles: sharedTmdb.length,
      trailingSeriesDetected: [...trailingMap.values()].map(v => ({ candidate: v.candidate, count: v.count })),
      numberedSeriesDetected: [...numberedMap.values()].slice(0, 50).map(v => ({ candidate: v.candidate, count: v.count })),
    },
    sharedTmdb: sharedTmdb.slice(0, 100),
    shownTitles: shown,
    builtTitles: built,
    files: files.map(f => describeFile(f, fileToTitle, trailingMap, numberedMap)),
    log: logBuffer.slice(),
  };
}

const dropEmpty = obj => {
  if (Array.isArray(obj)) return obj.map(dropEmpty);
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === false || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    out[k] = dropEmpty(v);
  }
  return out;
};

/**
 * Versión compacta para enviar: solo fichas sospechosas o con varios archivos, sus archivos,
 * las diferencias entre lo mostrado y lo reconstruido, y los últimos avisos.
 */
export function compactDiagnostics(diag, { maxTitles = 400, maxFiles = 4000 } = {}) {
  const ref = diag.shownTitles.length ? diag.shownTitles : diag.builtTitles;
  const interesting = ref
    .filter(t => t.suspicions.length || t.filesCount > 1)
    .sort((a, b) => (b.suspicions.length - a.suspicions.length) || (b.filesCount - a.filesCount))
    .slice(0, maxTitles);
  const ids = new Set(interesting.map(t => t.id));
  const titles = interesting.map(t => ({
    id: t.id, tipo: t.tipo, nombre: t.nombre, yearHint: t.yearHint, tmdbId: t.tmdbId,
    isUnknownSeries: t.isUnknownSeries, metadata: t.metadata, filesCount: t.filesCount,
    fileNames: t.fileNames.slice(0, 12), suspicions: t.suspicions, metadataSource: t.metadataSource,
  }));
  const files = diag.files
    .filter(f => f.assignedTitle && ids.has(f.assignedTitle.id))
    .slice(0, maxFiles)
    .map(f => ({
      messageId: f.messageId, fileName: f.fileName, captionFileName: f.captionFileName,
      caption: cut(f.caption, 220), captionTmdbId: f.captionTmdbId, mediaType: f.mediaType,
      season: f.season, episode: f.episode, identifiedAsMovie: f.identifiedAsMovie,
      parsed: { ...f.parsed, captionTitles: (f.parsed.captionTitles || []).slice(0, 2) },
      fileMetadata: f.fileMetadata, seriesMove: f.seriesMove,
      title: f.assignedTitle.id,
    }));
  // Diferencias entre lo que muestra la app y lo que sale al reconstruir desde los archivos
  const builtById = new Map(diag.builtTitles.map(t => [t.id, t]));
  const differences = [];
  if (diag.shownTitles.length) {
    for (const t of diag.shownTitles) {
      const b = builtById.get(t.id);
      if (!b) { differences.push({ id: t.id, nombre: t.nombre, onlyInShown: true }); continue; }
      if (b.nombre !== t.nombre || String(b.tmdbId || '') !== String(t.tmdbId || '') || b.filesCount !== t.filesCount || b.tipo !== t.tipo) {
        differences.push({ id: t.id, shown: { nombre: t.nombre, tipo: t.tipo, tmdbId: t.tmdbId, files: t.filesCount }, built: { nombre: b.nombre, tipo: b.tipo, tmdbId: b.tmdbId, files: b.filesCount } });
      }
    }
  }
  return dropEmpty({
    kind: diag.kind, compact: true, version: diag.version, generatedAt: diag.generatedAt,
    appVersion: diag.appVersion, platform: diag.platform, channel: diag.channel, summary: diag.summary,
    sharedTmdb: diag.sharedTmdb.slice(0, 60).map(x => ({ ...x, titles: x.titles.slice(0, 15), totalTitles: x.titles.length })),
    differences: differences.slice(0, 200),
    titles, files,
    log: diag.log.slice(-300),
  });
}

function downloadText(text, filename) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

const escHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Muestra un modal con el resumen y botones Descargar / Copiar / Compartir. */
export function showIdentificationDiagnosticsModal(diag) {
  let fullJson = null;
  const getFull = () => (fullJson ??= JSON.stringify(diag));
  const json = JSON.stringify(compactDiagnostics(diag));
  const safeName = String(diag.channel?.title || diag.channel?.id || 'canal').replace(/[^\w\-]+/g, '_').slice(0, 40);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const filename = `tgvideo-diagnostico-${safeName}-${stamp}.json`;
  const fullFilename = `tgvideo-diagnostico-COMPLETO-${safeName}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  const s = diag.summary;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:100070;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;padding:1rem;overflow:auto;-webkit-overflow-scrolling:touch;';
  overlay.innerHTML = `
    <div style="background:#181c24;border:1px solid rgba(255,255,255,0.18);border-radius:14px;max-width:560px;width:100%;color:#fff;padding:1.4rem;box-shadow:0 20px 50px rgba(0,0,0,0.9);max-height:90vh;overflow:auto;">
      <h3 style="margin:0 0 0.6rem;font-size:1.15rem;">🩺 Diagnóstico de identificación</h3>
      <p style="color:#94a3b8;font-size:0.88rem;margin:0 0 0.8rem;">${escHtml(diag.channel?.title || '')} · ${escHtml(diag.channel?.category || '')}</p>
      <ul style="margin:0 0 0.8rem;padding-left:1.1rem;font-size:0.9rem;line-height:1.5;">
        <li>Archivos: <b>${s.files}</b> · Fichas: <b>${s.shownTitles || s.builtTitles}</b></li>
        <li>Fichas con varios archivos: <b>${s.titlesWithSeveralFiles}</b></li>
        <li>Fichas sospechosas: <b style="color:${s.suspiciousTitles ? '#f87171' : '#4ade80'}">${s.suspiciousTitles}</b></li>
        <li>Mismo TMDB en varias fichas: <b>${s.tmdbSharedBySeveralTitles}</b></li>
        <li>Avisos de consola guardados: <b>${diag.log.length}</b></li>
      </ul>
      ${s.biggestGroups.length ? `<div style="font-size:0.8rem;color:#cbd5e1;margin-bottom:0.9rem;"><b>Grupos más grandes:</b><br>${s.biggestGroups.slice(0, 8).map(g => `${escHtml(g.nombre)} (${g.tipo}, ${g.files} archivos)`).join('<br>')}</div>` : ''}
      <p style="color:#94a3b8;font-size:0.8rem;margin:0 0 1rem;">No contiene sesión ni claves de Telegram/TMDB: solo nombres de archivo, captions e identificaciones. Archivo compacto (solo fichas sospechosas o agrupadas): <b>${(json.length / 1024 / 1024).toFixed(2)} MB</b>. Envíame este.</p>
      <div id="diag-status" style="font-size:0.85rem;color:#4ade80;min-height:1.2em;margin-bottom:0.6rem;"></div>
      <div style="display:flex;flex-wrap:wrap;gap:0.6rem;justify-content:flex-end;">
        <button type="button" data-focusable class="btn btn-primary" id="diag-download">⬇️ Descargar JSON</button>
        ${typeof navigator !== 'undefined' && navigator.share ? '<button type="button" data-focusable class="btn btn-secondary" id="diag-share">📤 Compartir</button>' : ''}
        <button type="button" data-focusable class="btn btn-secondary" id="diag-copy">📋 Copiar</button>
        <button type="button" data-focusable class="btn btn-secondary" id="diag-full">Completo (grande)</button>
        <button type="button" data-focusable class="btn btn-secondary" id="diag-close">Cerrar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const status = overlay.querySelector('#diag-status');
  const close = () => overlay.remove();
  overlay.querySelector('#diag-close').onclick = close;
  overlay.addEventListener('keydown', e => { if (e.key === 'Escape' || e.key === 'GoBack' || e.keyCode === 4) { e.preventDefault(); close(); } });
  overlay.querySelector('#diag-download').onclick = () => {
    try { downloadText(json, filename); status.textContent = `Descargado: ${filename}`; }
    catch (err) { status.style.color = '#f87171'; status.textContent = `No se pudo descargar: ${err.message || err}. Usa Copiar.`; }
  };
  overlay.querySelector('#diag-full').onclick = () => {
    try { const full = getFull(); downloadText(full, fullFilename); status.textContent = `Descargado completo (${(full.length / 1024 / 1024).toFixed(1)} MB): ${fullFilename}`; }
    catch (err) { status.style.color = '#f87171'; status.textContent = `No se pudo descargar: ${err.message || err}`; }
  };
  overlay.querySelector('#diag-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(json); status.textContent = 'Copiado al portapapeles.'; }
    catch (err) { status.style.color = '#f87171'; status.textContent = `No se pudo copiar: ${err.message || err}`; }
  };
  overlay.querySelector('#diag-share')?.addEventListener('click', async () => {
    try {
      const file = new File([json], filename, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: filename });
      else await navigator.share({ title: filename, text: json.slice(0, 50000) });
      status.textContent = 'Compartido.';
    } catch (err) { if (err?.name !== 'AbortError') { status.style.color = '#f87171'; status.textContent = `No se pudo compartir: ${err.message || err}`; } }
  });
  setTimeout(() => overlay.querySelector('#diag-download')?.focus(), 40);
}
