// src/ui/sportsInfoModal.js
// «Datos del evento»: lo que abre la ⓘ en las fichas de Deportes (antes abría la identificación
// TMDB de películas y series, que no sirve para partidos).
//
// - Deporte, competición y temporada son de la ficha: se pueden aplicar a todos sus vídeos.
// - Equipos, evento, fecha, jornada/ronda, resultado, parte y descripción son de cada vídeo.
// - TheSportsDB (gratis, sin alta) solo ayuda a rellenar: todo se puede escribir a mano.
// - Al guardar se reescribe el caption en Telegram con el mismo formato que «⚽ Subir deporte»
//   (sportsCaption.js), conservando las líneas «Partes:» y «Tamaño:» de las subidas por partes.
//   Solo en canales PROPIOS de deportes: en los externos no se escribe nada.
import { modal } from './settings.js';
import { attachSpatialNav } from './spatialNav.js';
import { bulkEditMessageCaptions } from '../library/telegramCaptions.js';
import {
  SPORT_PARTS, buildSportsCaption, buildSportsFileName, sportsSectionName, autoSportsSynopsis,
  guessDateFromName, guessPartFromName, guessTeamsFromName, seasonLabelFor,
} from '../upload/sportsCaption.js';
import { captionFields, isoDate, normArt, fileMatchKey, matchKey, competitionKey } from '../sports/sportsArtKeys.js';
import { carryArtEntry, competitionArtEntry } from '../sports/sportsArtStore.js';
import { ownSportsChannel } from './sportsArtModal.js';
import { saveSportsArt, schedulePublish } from '../sports/sportsArtSync.js';
import { SPORT_CHOICES, searchMatch, searchTeam, leagueArt } from '../sports/sportsDb.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;
const KEEP_LINE_RE = /^\s*(?:Partes|Tamaño)\s*:/i;
const OTHER = '__other__';

const fileCaption = (f) => String(f?.rawCaption || f?.caption || '');
const fileNameOf = (f) => f?.captionFileName || f?.fileName || f?.label || '';
const extOf = (f) => String(f?.fileName || f?.captionFileName || '').match(/\.[a-zA-Z0-9]{2,5}$/)?.[0] || '.mp4';

/** Datos actuales de un vídeo (del caption; si no es un caption de deportes, lo que se adivine del nombre). */
function readFileData(f) {
  const cap = fileCaption(f);
  const c = captionFields(cap);
  const isSports = normArt(c.tipo) === 'deporte';
  const name = fileNameOf(f);
  const teams = guessTeamsFromName(name);
  const d = {
    isSports,
    sport: c.deporte || '',
    competition: c.competicion || '',
    seasonLabel: c.temporada_deportiva || '',
    round: c.jornada || c.ronda || '',
    home: c.local || (isSports ? '' : teams?.home || ''),
    away: c.visitante || (isSports ? '' : teams?.away || ''),
    eventName: c.evento || '',
    date: isoDate(c.fecha) || guessDateFromName(name),
    result: c.resultado || '',
    part: c.parte || guessPartFromName(name) || 'Partido completo',
    synopsis: c.sinopsis || '',
    keepLines: cap.split(/\r?\n/).filter(l => KEEP_LINE_RE.test(l)),
    originalName: name,
  };
  // Descripción generada sola: se vuelve a generar con los datos nuevos
  if (d.synopsis && d.synopsis === autoSportsSynopsis(d)) d.synopsis = '';
  return d;
}

/**
 * Caption nuevo de un vídeo. El nombre se rehace con los datos («España vs Argentina (19/07/2026) Final…»)
 * si ya tenía formato de deportes o si se ha editado; un vídeo sin equipos ni evento conserva su nombre.
 */
function captionFor(f, d, { renameFile }) {
  const who = (d.home && d.away) || d.eventName;
  const fileName = who && (renameFile || d.isSports)
    ? buildSportsFileName(d, extOf(f))
    : (d.originalName || `Evento${extOf(f)}`);
  const base = buildSportsCaption({ ...d, fileName });
  return [base, ...(d.keepLines || [])].join('\n');
}

function sportOptions(current) {
  const list = [...SPORT_CHOICES];
  if (current && !list.some(s => normArt(s) === normArt(current))) list.unshift(current);
  const sel = list.find(s => normArt(s) === normArt(current)) || '';
  return `<option value="" ${!sel ? 'selected' : ''}>— Elegir deporte —</option>`
    + list.map(s => `<option value="${esc(s)}" ${s === sel ? 'selected' : ''}>${esc(s)}</option>`).join('')
    + `<option value="${OTHER}">Otro (escribirlo)…</option>`;
}

function videoLabel(f, i) {
  const d = readFileData(f);
  const who = d.home && d.away ? `${d.home} vs ${d.away}` : (d.eventName || String(fileNameOf(f)).replace(VIDEO_EXT_RE, ''));
  const date = d.date ? ` (${d.date.slice(8, 10)}/${d.date.slice(5, 7)}/${d.date.slice(0, 4)})` : '';
  const part = d.part && d.part !== 'Partido completo' ? ` · ${d.part}` : '';
  return `${i + 1}. ${who}${date}${part}`.slice(0, 120);
}

/**
 * @param {object} opts
 * @param {object} opts.title           ficha deportiva
 * @param {object} [opts.file]          vídeo que se edita primero
 * @param {object} [opts.tg]
 * @param {(info: { sections: string[] }) => void} [opts.onSaved]
 */
export function showSportsInfoModal({ title: t, file = null, tg = null, onSaved = null }) {
  const files = (t?.archivos || []).filter(Boolean);
  if (!files.length) return;
  const channel = ownSportsChannel(t);
  const first = file && files.includes(file) ? file : files[0];
  const base = readFileData(first);
  // La ficha toma deporte/competición/temporada del primer vídeo que los tenga
  for (const f of files) {
    const d = readFileData(f);
    base.sport = base.sport || d.sport;
    base.competition = base.competition || d.competition;
    base.seasonLabel = base.seasonLabel || d.seasonLabel;
  }
  if (!base.sport && t.channel?.group && t.channel.group !== 'Sin grupo') base.sport = t.channel.group;
  if (!base.competition) base.competition = t.nombre || '';

  const edits = new Map(); // key del vídeo → datos propios del formulario
  const touched = new Set(); // vídeos cuyos datos propios ha cambiado el usuario
  let currentKey = first.key;
  let picked = null;       // partido elegido en TheSportsDB (para las imágenes)

  const body = `
    <div class="sports-info" id="sports-info" style="display:flex;flex-direction:column;gap:0.7rem;max-width:44rem;">
      <p style="margin:0;color:#aaa;font-size:0.85rem;line-height:1.45;">${channel
        ? 'Se reescribe el caption del vídeo en tu canal de Telegram, así que el cambio se ve en todos tus equipos.'
        : '⚠️ Este canal no es tuyo: aquí no se puede reescribir nada. Los datos solo se pueden cambiar en tus canales «…::Deportes::tgstorage».'}</p>

      <div style="font-weight:700;color:#e2e8f0;">Ficha</div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="si-sport">Deporte:</label>
          <select class="admin-select" data-focusable id="si-sport" aria-label="Deporte">${sportOptions(base.sport)}</select>
          <input type="text" class="admin-input" data-focusable id="si-sport-other" placeholder="Escribe el deporte" hidden style="margin-top:0.35rem;" />
        </div>
        <div class="admin-field-group">
          <label for="si-competition">Competición <span style="color:#888;font-weight:normal;">(da nombre a la ficha)</span>:</label>
          <input type="text" class="admin-input" data-focusable id="si-competition" value="${esc(base.competition)}" placeholder="Ej. LaLiga, Champions League, Mundial 2026" />
        </div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group">
          <label for="si-season">Temporada <span style="color:#888;font-weight:normal;">(opcional)</span>:</label>
          <input type="text" class="admin-input" data-focusable id="si-season" value="${esc(base.seasonLabel)}" placeholder="Ej. ${esc(seasonLabelFor(base.date))}" />
        </div>
        ${files.length > 1 ? `<label class="admin-field-group" style="flex-direction:row;align-items:center;gap:0.5rem;cursor:pointer;">
          <input type="checkbox" data-focusable id="si-apply-all" checked />
          <span>Aplicar deporte, competición y temporada a los ${files.length} vídeos</span>
        </label>` : '<div></div>'}
      </div>

      <div style="font-weight:700;color:#e2e8f0;margin-top:0.3rem;">Vídeo</div>
      ${files.length > 1 ? `<div class="admin-field-group">
        <label for="si-file">Vídeo que estás editando:</label>
        <select class="admin-select" data-focusable id="si-file" aria-label="Vídeo">${files.map((f, i) => `<option value="${esc(f.key)}" ${f === first ? 'selected' : ''}>${esc(videoLabel(f, i))}</option>`).join('')}</select>
      </div>` : ''}
      <div class="admin-grid-2col">
        <div class="admin-field-group"><label for="si-home">Equipo local:</label>
          <input type="text" class="admin-input" data-focusable id="si-home" placeholder="Ej. Real Madrid" /></div>
        <div class="admin-field-group"><label for="si-away">Equipo visitante:</label>
          <input type="text" class="admin-input" data-focusable id="si-away" placeholder="Ej. FC Barcelona" /></div>
      </div>
      <div class="admin-field-group"><label for="si-event">Nombre del evento <span style="color:#888;font-weight:normal;">(solo si no es un partido entre dos equipos)</span>:</label>
        <input type="text" class="admin-input" data-focusable id="si-event" placeholder="Ej. GP de Mónaco" /></div>
      <div class="admin-grid-2col">
        <div class="admin-field-group"><label for="si-date">Fecha:</label>
          <input type="date" class="admin-input" data-focusable id="si-date" /></div>
        <div class="admin-field-group"><label for="si-round">Jornada o ronda:</label>
          <input type="text" class="admin-input" data-focusable id="si-round" placeholder="Ej. 15, Octavos (ida), Final" /></div>
      </div>
      <div class="admin-grid-2col">
        <div class="admin-field-group"><label for="si-result">Resultado:</label>
          <input type="text" class="admin-input" data-focusable id="si-result" placeholder="Ej. 2-1" /></div>
        <div class="admin-field-group"><label for="si-part">Parte:</label>
          <select class="admin-select" data-focusable id="si-part" aria-label="Parte">${SPORT_PARTS.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}</select></div>
      </div>
      <div class="admin-field-group"><label for="si-synopsis">Descripción <span style="color:#888;font-weight:normal;">(vacía = se genera sola)</span>:</label>
        <textarea class="admin-textarea" data-focusable id="si-synopsis" rows="2"></textarea></div>

      <div style="background:rgba(56,189,248,0.07);border:1px solid rgba(56,189,248,0.25);border-radius:8px;padding:0.6rem 0.8rem;display:flex;flex-direction:column;gap:0.5rem;">
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;">
          <strong style="color:#7dd3fc;font-size:0.9rem;">TheSportsDB</strong>
          <button type="button" class="btn btn-secondary" data-focusable id="si-find-match">🔍 Buscar partido</button>
          <button type="button" class="btn btn-secondary" data-focusable id="si-find-teams">Comprobar equipos</button>
        </div>
        <div id="si-db-results" style="display:flex;flex-direction:column;gap:0.35rem;font-size:0.85rem;color:#cbd5e1;"></div>
        <div id="si-db-images" hidden style="display:flex;flex-direction:column;gap:0.3rem;font-size:0.85rem;"></div>
      </div>

      <div id="si-preview" style="background:rgba(255,255,255,0.04);border:1px dashed rgba(255,255,255,0.15);border-radius:8px;padding:0.55rem 0.8rem;font-size:0.85rem;color:#ccc;"></div>
      <p id="si-status" role="status" style="color:#fca5a5;min-height:1.2em;margin:0;"></p>
      <div style="display:flex;gap:0.8rem;justify-content:flex-end;">
        <button type="button" class="btn btn-secondary" data-focusable id="si-cancel">Cancelar</button>
        ${channel ? '<button type="button" class="btn" data-focusable id="si-save">Guardar</button>' : ''}
      </div>
    </div>`;

  const { overlay, close } = modal('Datos del evento', body, esc(t.nombre || ''));
  const root = overlay.querySelector('#sports-info');
  attachSpatialNav(root);
  const $ = (id) => root.querySelector(`#${id}`);
  const status = $('si-status');
  const sportSel = $('si-sport');
  const sportOther = $('si-sport-other');

  const sportValue = () => (sportSel.value === OTHER ? sportOther.value.trim() : sportSel.value.trim());
  const setSport = (s) => {
    if (!s) return;
    const opt = [...sportSel.options].find(o => o.value !== OTHER && normArt(o.value) === normArt(s));
    if (opt) { sportSel.value = opt.value; sportOther.hidden = true; } else { sportSel.value = OTHER; sportOther.hidden = false; sportOther.value = s; }
  };
  sportSel.addEventListener('change', () => {
    sportOther.hidden = sportSel.value !== OTHER;
    if (!sportOther.hidden) sportOther.focus();
    renderPreview();
  });

  const common = () => ({ sport: sportValue(), competition: $('si-competition').value.trim(), seasonLabel: $('si-season').value.trim() });
  const ownFields = () => ({
    home: $('si-home').value.trim(), away: $('si-away').value.trim(), eventName: $('si-event').value.trim(),
    date: $('si-date').value, round: $('si-round').value.trim(), result: $('si-result').value.trim(),
    part: $('si-part').value, synopsis: $('si-synopsis').value.trim(),
  });
  const fileByKey = (k) => files.find(f => f.key === k);

  const loadVideo = (f) => {
    const d = { ...readFileData(f), ...(edits.get(f.key) || {}) };
    $('si-home').value = d.home || '';
    $('si-away').value = d.away || '';
    $('si-event').value = d.eventName || '';
    $('si-date').value = d.date || '';
    $('si-round').value = d.round || '';
    $('si-result').value = d.result || '';
    $('si-part').value = SPORT_PARTS.includes(d.part) ? d.part : 'Otro';
    $('si-synopsis').value = d.synopsis || '';
    picked = null;
    $('si-db-results').innerHTML = '';
    $('si-db-images').hidden = true;
    renderPreview();
  };
  const rememberVideo = () => { if (currentKey) edits.set(currentKey, ownFields()); };

  const applyAllOn = () => ($('si-apply-all') ? $('si-apply-all').checked : true);
  // Vídeos que se guardan: todos (si se aplica a la ficha) o el que se edita y los ya tocados
  const inScope = (f) => applyAllOn() || f.key === currentKey || touched.has(f.key);
  const dataFor = (f) => {
    const d = { ...readFileData(f), ...(touched.has(f.key) || f.key === currentKey ? (edits.get(f.key) || {}) : {}) };
    if (inScope(f)) Object.assign(d, common());
    return d;
  };

  function renderPreview() {
    rememberVideo();
    const f = fileByKey(currentKey);
    const d = dataFor(f);
    const name = captionFor(f, d, { renameFile: touched.has(f.key) }).match(/^Nombre de archivo:\s*(.+)$/m)?.[1] || '';
    $('si-preview').innerHTML = `Ficha: <strong>${esc(sportsSectionName(d))}</strong><br>Nombre del vídeo: <strong>${esc(name)}</strong>`;
  }

  const OWN_IDS = new Set(['si-home', 'si-away', 'si-event', 'si-date', 'si-round', 'si-result', 'si-part', 'si-synopsis']);
  root.querySelectorAll('input, textarea, select').forEach(el => {
    if (el.id === 'si-file') return;
    const onEdit = () => { if (OWN_IDS.has(el.id)) touched.add(currentKey); renderPreview(); };
    el.addEventListener('input', onEdit);
    el.addEventListener('change', onEdit);
  });
  $('si-file')?.addEventListener('change', (e) => {
    rememberVideo();
    currentKey = e.target.value;
    loadVideo(fileByKey(currentKey));
  });

  setSport(base.sport);
  loadVideo(first);

  // ───────────── TheSportsDB ─────────────
  const results = $('si-db-results');
  const images = $('si-db-images');
  const dbBusy = (on) => ['si-find-match', 'si-find-teams'].forEach(id => { const b = $(id); if (b) b.disabled = on; });

  const thumbHtml = (url) => url ? `<img src="${esc(url)}/tiny" alt="" referrerpolicy="no-referrer" style="width:34px;height:48px;object-fit:cover;border-radius:3px;flex:0 0 auto;" onerror="this.remove()">` : '';
  const showImageOptions = (ev) => {
    const render = () => {
      const opts = [];
      const comp = ev.leaguePoster || ev.leagueBadge;
      if (comp) opts.push(`<label style="display:flex;gap:0.45rem;align-items:center;cursor:pointer;"><input type="checkbox" data-focusable id="si-img-comp" />${thumbHtml(comp)} Usar ${ev.leaguePoster ? 'el póster' : 'el escudo'} de «${esc(ev.league)}» como portada de la competición</label>`);
      if (ev.image) opts.push(`<label style="display:flex;gap:0.45rem;align-items:center;cursor:pointer;"><input type="checkbox" data-focusable id="si-img-match" />${thumbHtml(ev.image)} Usar el póster de TheSportsDB como imagen del partido</label>`);
      const was = { comp: $('si-img-comp')?.checked, match: $('si-img-match')?.checked };
      images.innerHTML = opts.join('');
      if (was.comp && $('si-img-comp')) $('si-img-comp').checked = true;
      if (was.match && $('si-img-match')) $('si-img-match').checked = true;
      images.hidden = !opts.length || !channel;
    };
    render();
    // Póster vertical de la competición (una consulta más); si no hay, se queda el escudo
    if (ev.leagueId && ev.leaguePoster === undefined) {
      leagueArt(ev.leagueId).then(a => {
        ev.leaguePoster = a.poster || '';
        if (picked === ev && overlay.isConnected) render();
      });
    }
  };

  const applyEvent = (ev) => {
    picked = ev;
    touched.add(currentKey);
    if (ev.home && ev.away) { $('si-home').value = ev.home; $('si-away').value = ev.away; $('si-event').value = ''; }
    else if (ev.eventName) $('si-event').value = ev.eventName;
    if (ev.date) $('si-date').value = ev.date;
    // Ronda ya traducida por sportsDb.js («Final», «Octavos de final» o el número de jornada)
    if (ev.round && !$('si-round').value.trim()) $('si-round').value = ev.round;
    if (ev.result) $('si-result').value = ev.result;
    if (ev.sport && !sportValue()) setSport(ev.sport);
    if (ev.seasonLabel && !$('si-season').value.trim()) $('si-season').value = ev.seasonLabel;
    if (ev.league && !$('si-competition').value.trim()) $('si-competition').value = ev.league;
    showImageOptions(ev);
    const comp = $('si-competition').value.trim();
    results.innerHTML = `<div>✓ Datos de <strong>${esc(ev.eventName)}</strong> (${esc(ev.date)}) aplicados. Revísalos antes de guardar.</div>`
      + (ev.league && normArt(ev.league) !== normArt(comp)
        ? `<div>TheSportsDB la llama «${esc(ev.league)}». <button type="button" class="btn btn-secondary" data-focusable id="si-use-league" style="padding:0.2rem 0.6rem;font-size:0.8rem;">Usar ese nombre</button> <span style="color:#888;">(cambiar la competición puede mover el vídeo a otra ficha)</span></div>`
        : '');
    $('si-use-league')?.addEventListener('click', () => { $('si-competition').value = ev.league; renderPreview(); $('si-use-league').remove(); });
    renderPreview();
  };

  $('si-find-match').onclick = async () => {
    const own = ownFields();
    status.textContent = '';
    results.textContent = 'Buscando en TheSportsDB…';
    dbBusy(true);
    try {
      const list = await searchMatch(
        { home: own.home, away: own.away, eventName: own.eventName, date: own.date, round: own.round, competition: common().competition },
        (msg) => { results.textContent = msg; },
      );
      if (!list.length) {
        results.innerHTML = 'No lo encuentro. Prueba con la competición y la ronda (p. ej. «Mundial 2026» y «Final»), revisa la fecha o usa «Comprobar equipos». Si es un equipo poco conocido, rellénalo a mano.';
        return;
      }
      results.innerHTML = list.map((ev, i) => `<button type="button" class="btn btn-secondary si-db-pick" data-focusable data-idx="${i}" style="text-align:left;display:flex;gap:0.55rem;align-items:center;padding:0.35rem 0.6rem;">
          ${ev.leagueBadge ? `<img src="${esc(ev.leagueBadge)}/tiny" alt="" referrerpolicy="no-referrer" style="width:28px;height:28px;object-fit:contain;flex:0 0 auto;" onerror="this.remove()">` : ''}
          <span><strong>${esc(ev.eventName)}</strong>${ev.result ? ` · ${esc(ev.result)}` : ''}<br><span style="color:#94a3b8;">${esc(ev.date)} · ${esc(ev.league)}${ev.sport ? ` · ${esc(ev.sport)}` : ''}</span></span>
        </button>`).join('');
      results.querySelectorAll('.si-db-pick').forEach(btn => { btn.onclick = () => applyEvent(list[Number(btn.dataset.idx)]); });
      results.querySelector('.si-db-pick')?.focus({ preventScroll: true });
    } catch (e) {
      results.textContent = e?.message || String(e);
    } finally {
      dbBusy(false);
    }
  };

  $('si-find-teams').onclick = async () => {
    const own = ownFields();
    if (!own.home && !own.away) { results.textContent = 'Escribe al menos un equipo.'; return; }
    results.textContent = 'Comprobando equipos en TheSportsDB…';
    dbBusy(true);
    try {
      const [h, a] = [await searchTeam(own.home), await searchTeam(own.away)];
      const line = (input, team, label) => team
        ? `<div style="display:flex;gap:0.5rem;align-items:center;">${team.badge ? `<img src="${esc(team.badge)}/tiny" alt="" referrerpolicy="no-referrer" style="width:24px;height:24px;object-fit:contain;" onerror="this.remove()">` : ''}${label}: <strong>${esc(team.name)}</strong> <span style="color:#94a3b8;">(${esc([team.league, team.country].filter(Boolean).join(' · '))})</span></div>`
        : (input ? `<div>${label}: «${esc(input)}» no aparece con ese nombre exacto.</div>` : '');
      results.innerHTML = line(own.home, h, 'Local') + line(own.away, a, 'Visitante')
        + ((h || a) ? '<div style="color:#94a3b8;">Se han puesto los nombres oficiales; puedes volver a cambiarlos.</div>' : '');
      if (h) $('si-home').value = h.name;
      if (a) $('si-away').value = a.name;
      if (h || a) touched.add(currentKey);
      const ref = h || a;
      if (ref?.sport && !sportValue()) setSport(ref.sport);
      if (ref?.league && !$('si-competition').value.trim()) $('si-competition').value = ref.league;
      renderPreview();
    } catch (e) {
      results.textContent = e?.message || String(e);
    } finally {
      dbBusy(false);
    }
  };

  // ───────────── Guardar ─────────────
  $('si-cancel').onclick = close;
  const saveBtn = $('si-save');
  if (saveBtn) saveBtn.onclick = async () => {
    rememberVideo();
    const c = common();
    if (!c.competition && !c.sport) { status.textContent = 'Pon al menos el deporte o la competición.'; return; }
    const client = tg?.getClient?.();
    if (!client) { status.textContent = 'Telegram aún no está listo. Prueba en unos segundos.'; return; }
    const items = [];
    const sections = new Set();
    for (const f of files) {
      if (!inScope(f)) continue;
      const d = dataFor(f);
      const finalCaption = captionFor(f, d, { renameFile: touched.has(f.key) });
      sections.add(sportsSectionName(d));
      if (finalCaption.trim() !== fileCaption(f).trim()) items.push({ file: f, finalCaption });
    }
    const wantComp = $('si-img-comp')?.checked && (picked?.leaguePoster || picked?.leagueBadge);
    const wantMatch = $('si-img-match')?.checked && picked?.image;
    if (!items.length && !wantComp && !wantMatch) { status.textContent = 'No hay cambios que guardar.'; return; }

    root.querySelectorAll('button, input, select, textarea').forEach(el => { el.disabled = true; });
    status.style.color = '#38bdf8';
    status.textContent = items.length ? `Guardando ${items.length} vídeo(s) en Telegram…` : 'Guardando imágenes…';
    const notes = [];
    try {
      // Claves de las portadas ANTES de reescribir los captions (al cambiar equipos, fecha o
      // competición cambia la clave y la portada se quedaba atrás)
      const oldComp = competitionArtEntry(t);
      const carries = items.map(({ file: f }) => {
        const d = dataFor(f);
        return { from: fileMatchKey(f), to: matchKey(d), fields: { kind: 'match', sport: d.sport || '', competition: d.competition || '', date: d.date || '', home: d.home || '', away: d.away || '', eventName: d.eventName || '' } };
      });
      if (items.length) {
        const res = await bulkEditMessageCaptions({ client, tg, title: t, items, taskTitle: 'Datos del evento', statusEl: status });
        if (res.failedCount) {
          const why = res.failedDetails?.[0]?.reason || '';
          notes.push(`No se pudieron guardar ${res.failedCount} vídeo(s)${why ? `: ${why}` : ''}.`);
        }
      }
      let carried = false;
      for (const c of carries) carried = carryArtEntry(c.from, c.to, c.fields) || carried;
      const cc = common();
      if (oldComp && cc.competition) {
        carried = carryArtEntry(oldComp.key, competitionKey(cc.sport, cc.competition), { kind: 'competition', sport: cc.sport || '', competition: cc.competition }) || carried;
      }
      if (carried) schedulePublish();
      const f = fileByKey(currentKey);
      const d = dataFor(f);
      if (wantComp) {
        const r = await saveSportsArt({ kind: 'competition', sport: d.sport, competition: d.competition }, { url: picked.leaguePoster || picked.leagueBadge, channel }).catch(e => ({ message: String(e?.message || e) }));
        if (r?.message) notes.push(`Portada: ${r.message}`);
      }
      if (wantMatch) {
        const r = await saveSportsArt({ kind: 'match', sport: d.sport, competition: d.competition, date: d.date, home: d.home, away: d.away, eventName: d.eventName }, { url: picked.image, channel }).catch(e => ({ message: String(e?.message || e) }));
        if (r?.message) notes.push(`Imagen del partido: ${r.message}`);
      }
      const ficha = String(t.nombre || '').trim().toLowerCase();
      const moved = [...sections].some(s => s.trim().toLowerCase() !== ficha);
      // En un canal dedicado («Champions:Fútbol::Deportes») todo el canal es una sola ficha
      const dedicated = String(channel?.title || channel?.name || '').split('::')[0].includes(':');
      if (moved && channel && !dedicated) {
        notes.push('Con la competición nueva, el vídeo pasará a su ficha al pulsar «Actualizar biblioteca».');
      }
      status.style.color = notes.some(n => n.startsWith('No se pudieron')) ? '#fca5a5' : '#4ade80';
      status.textContent = notes.length ? notes.join(' ') : '✓ Guardado.';
      onSaved?.({ sections: [...sections] });
      setTimeout(() => { if (overlay.isConnected) close(); }, notes.length ? 4500 : 900);
    } catch (e) {
      status.style.color = '#fca5a5';
      status.textContent = `No se pudo guardar: ${e?.message || e}`;
      root.querySelectorAll('button, input, select, textarea').forEach(el => { el.disabled = false; });
    }
  };

  setTimeout(() => sportSel.focus({ preventScroll: true }), 30);
}
