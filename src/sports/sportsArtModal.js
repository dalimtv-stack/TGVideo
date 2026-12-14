// src/ui/sportsArtModal.js
// Portadas de deportes: ventana para elegir la portada de una competición o la imagen de un partido,
// y refresco en vivo de las tarjetas cuando cambian (aquí o en otro equipo / cuenta).
//
// La imagen se guarda para TODOS (sports/sportsArtSync.js): foto en el canal propio de deportes y
// en la videoteca. En canales externos nunca se escribe: ahí solo se guarda en la videoteca.
import { modal } from './settings.js';
import { attachSpatialNav } from './spatialNav.js';
import { loadPoster } from '../metadata/posterCache.js';
import { applyImagePrefs } from '../metadata/imagePrefs.js';
import { updateTvCardPoster } from '../skins/androidtv/tvShared.js';
import { ART_EVENT, registeredSportsTitles, competitionArtEntry, getArtEntry, artUrlOf } from '../sports/sportsArtStore.js';
import { titleCompetition, matchFromCaption, matchKey, artLabel } from '../sports/sportsArtKeys.js';
import { saveSportsArt, removeSportsArt } from '../sports/sportsArtSync.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Canal donde se puede publicar la foto: solo canales PROPIOS de deportes (nunca externos). */
export function ownSportsChannel(t) {
  const ch = t?.channel;
  if (!ch || ch.isExternal || ch.category !== 'Deportes') return null;
  if (String(ch.id || '').startsWith('ext-') || String(ch.id || '').includes('_top_')) return null;
  return ch;
}

/** Datos de la portada de competición de una ficha. */
export function competitionArtData(t) {
  const { sport, competition } = titleCompetition(t);
  return { kind: 'competition', sport, competition };
}

/** Datos de la imagen del partido de un vídeo (null si su caption no trae fecha y equipos/evento). */
export function matchArtData(t, f) {
  const m = matchFromCaption(f?.rawCaption || f?.caption || '');
  if (!m || !matchKey(m)) return null;
  return { kind: 'match', ...m };
}

/**
 * @param {object} opts
 * @param {object} opts.title        ficha deportiva
 * @param {object} [opts.file]       vídeo: imagen del partido (si no, portada de la competición)
 * @param {() => void} [opts.onProfileImage]  abre el selector de imagen solo para este perfil
 * @param {() => void} [opts.onSaved]
 */
export function showSportsArtModal({ title, file = null, onProfileImage = null, onSaved = null }) {
  const data = file ? matchArtData(title, file) : competitionArtData(title);
  const isMatch = Boolean(file);
  const heading = isMatch ? 'Imagen del partido' : 'Portada de la competición';
  if (!data) {
    modal(heading, `<p style="color:#ccc;line-height:1.5;">Este vídeo no tiene en su caption la fecha y los equipos (o el evento) del partido, así que no se le puede asociar una imagen.<br>Los vídeos subidos con «⚽ Subir deporte / partido» ya los llevan.</p>`);
    return;
  }
  const entry = isMatch ? getArtEntry(matchKey(data)) : competitionArtEntry(title);
  const current = artUrlOf(entry);
  const channel = ownSportsChannel(title);
  const body = `
    <div class="sports-art" id="sports-art">
      <div class="sports-art-preview ${isMatch ? 'is-wide' : ''}">${current ? '<img alt="" id="sa-img">' : '<span>Sin imagen</span>'}</div>
      <p class="sports-art-help">${channel
        ? 'Se guarda para todos: tus perfiles y equipos, y cualquier cuenta con acceso a este canal de deportes.'
        : 'Se guarda para todos tus perfiles y equipos (este canal no es tuyo: en él no se escribe nada).'}</p>
      <label class="sports-art-label" for="sa-url">URL de la imagen</label>
      <input type="url" id="sa-url" data-focusable inputmode="url" placeholder="https://…" value="${esc(entry?.url || '')}">
      <label class="sports-art-label" for="sa-file">o una imagen de este equipo</label>
      <input type="file" id="sa-file" data-focusable accept="image/*">
      <p class="sports-art-status" id="sa-status" role="status"></p>
      <div class="sports-art-actions">
        <button class="btn" data-focusable id="sa-save">Guardar para todos</button>
        ${entry ? '<button class="btn btn-secondary" data-focusable id="sa-remove">Quitar</button>' : ''}
        ${!isMatch && onProfileImage ? '<button class="btn btn-secondary" data-focusable id="sa-profile">Solo este perfil…</button>' : ''}
      </div>
    </div>`;
  const { overlay, close } = modal(heading, body, esc(artLabel(data)));
  const root = overlay.querySelector('#sports-art');
  attachSpatialNav(root);
  const img = root.querySelector('#sa-img');
  if (img && current) loadPoster(img, current);
  const status = root.querySelector('#sa-status');
  const saveBtn = root.querySelector('#sa-save');
  const busy = (on) => root.querySelectorAll('button, input').forEach(el => { el.disabled = on; });

  saveBtn.onclick = async () => {
    const url = root.querySelector('#sa-url').value.trim();
    const blob = root.querySelector('#sa-file').files?.[0] || null;
    if (url && !/^https?:\/\//i.test(url)) { status.textContent = 'La URL debe empezar por http:// o https://'; return; }
    if (!url && !blob) { status.textContent = 'Escribe una URL o elige una imagen.'; return; }
    busy(true);
    status.textContent = 'Guardando en Telegram…';
    try {
      const res = await saveSportsArt(data, { blob, url, channel });
      status.textContent = res.message;
      if (res.ok) { onSaved?.(); setTimeout(close, res.shared ? 900 : 2600); }
    } catch (e) {
      status.textContent = `No se pudo guardar: ${e?.message || e}`;
    } finally {
      if (overlay.isConnected) busy(false);
    }
  };
  root.querySelector('#sa-remove')?.addEventListener('click', async () => {
    busy(true);
    const res = await removeSportsArt(data).catch(e => ({ ok: false, message: String(e?.message || e) }));
    status.textContent = res.message;
    if (res.ok) { onSaved?.(); setTimeout(close, 700); } else busy(false);
  });
  root.querySelector('#sa-profile')?.addEventListener('click', () => { close(); onProfileImage?.(); });
  setTimeout(() => (root.querySelector('#sa-url') || saveBtn)?.focus({ preventScroll: true }), 30);
}

// ───────────────────────── refresco en vivo ─────────────────────────
let detailRefresher = null;
/** libraryViews registra cómo repintar la ficha abierta (cabecera e imágenes de los partidos). */
export function setSportsDetailRefresher(fn) { detailRefresher = typeof fn === 'function' ? fn : null; }

function updateDefaultCards(t) {
  const url = t.metadata?.poster || '';
  document.querySelectorAll(`.lib-card[data-title="${CSS.escape(String(t.id))}"] .lib-card-poster`).forEach(poster => {
    let image = poster.querySelector('img.poster-image');
    if (!url) { image?.remove(); poster.classList.remove('has-poster'); return; }
    poster.classList.add('has-poster');
    if (!image) {
      image = document.createElement('img');
      image.className = 'poster-image';
      image.alt = '';
      poster.prepend(image);
    }
    image.setAttribute('data-poster-url', url);
    loadPoster(image, url);
  });
  document.querySelectorAll(`.carousel-item[data-title="${CSS.escape(String(t.id))}"] img.carousel-poster`).forEach(img => {
    if (url) loadPoster(img, url);
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener(ART_EVENT, () => {
    const profile = window.currentProfile;
    if (!profile) return;
    for (const t of registeredSportsTitles()) {
      if (!applyImagePrefs(t, profile)) continue;
      updateDefaultCards(t);
      updateTvCardPoster(t);
    }
    try { detailRefresher?.(); } catch (_) {}
  });
}
