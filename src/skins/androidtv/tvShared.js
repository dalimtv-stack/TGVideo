// src/skins/androidtv/tvShared.js
// Piezas comunes de la skin Android TV: escape HTML, fondo de ondas, tarjetas y carátulas.
import { memoryCache, loadPoster } from '../../metadata/posterCache.js';
import { getTvWaves } from './tvSkinPrefs.js';
import { titleState } from '../../player/progress.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const titleName = (t) => t?.metadata?.name || t?.metadata?.title || t?.nombre || 'Sin título';

export function seedColor(seed) {
  let h = 0;
  for (let i = 0; i < (seed || '').length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}deg 35% 18%)`;
}

/** Fondo negro con ondas de color suaves (CSS puro; se apaga en Ajustes > Skin). */
export function wavesHtml() {
  return `<div class="tv-waves ${getTvWaves() ? '' : 'is-off'}" aria-hidden="true"><i></i><i></i><i></i><i></i></div>`;
}

function yearOf(t) {
  const d = t?.metadata?.date || t?.archivos?.[0]?.metadata?.date;
  return d ? String(d).slice(0, 4) : (t?.yearHint ? String(t.yearHint) : '');
}

export function cardSubtitle(t) {
  if (t?.tipo === 'serie') {
    const n = t.archivos?.length || 0;
    return [yearOf(t), n ? `${n} ${n === 1 ? 'episodio' : 'episodios'}` : ''].filter(Boolean).join(' · ');
  }
  if (t?.isSaga) {
    const n = t.archivos?.length || 0;
    return n ? `${n} películas` : 'Colección';
  }
  return yearOf(t);
}

/** Tarjeta de título (portada vertical o miniatura apaisada con `wide` y progreso). */
export function tvCardHtml(t, { rowId = '', wide = false, progress = null } = {}) {
  const url = wide ? (t?.metadata?.backdrop || t?.metadata?.poster) : t?.metadata?.poster;
  const name = titleName(t);
  const src = url ? (memoryCache.get(url) || url) : '';
  let sub = cardSubtitle(t);
  let progressPct = 0;

  if (rowId === 'continue' && progress) {
    const st = titleState(t, progress);
    const nextFile = st.next || t?.archivos?.[0];
    const p = nextFile ? progress[nextFile.key] : null;
    if (p?.duration > 0 && p?.current_time > 0) {
      progressPct = Math.min(100, Math.max(0, Math.round((p.current_time / p.duration) * 100)));
    }
    if (t?.tipo === 'serie') {
      const epNum = nextFile?.metadata?.episode || nextFile?.numeroEpisodio;
      const seasonNum = nextFile?.metadata?.season || nextFile?.temporada || 1;
      const epLabel = epNum ? `T${seasonNum}·E${epNum}` : (nextFile?.label || 'Siguiente ep.');
      if (p?.duration > 0 && p?.current_time > 0) {
        const remMin = Math.max(1, Math.ceil((p.duration - p.current_time) / 60));
        sub = `${epLabel} · ${remMin} min restantes`;
      } else if (p?.current_time > 0) {
        sub = `${epLabel} · min ${Math.floor(p.current_time / 60)}`;
      } else {
        sub = `${epLabel} · Siguiente`;
      }
    } else {
      if (p?.duration > 0 && p?.current_time > 0) {
        const remMin = Math.max(1, Math.ceil((p.duration - p.current_time) / 60));
        sub = `${remMin} min restantes`;
      } else if (p?.current_time > 0) {
        sub = `min ${Math.floor(p.current_time / 60)}`;
      }
    }
  }

  return `
    <button type="button" class="tv-card ${wide ? 'tv-card--wide' : ''}" data-focusable data-title="${esc(t.id)}" data-row="${esc(rowId)}" data-tv-key="card-${esc(rowId)}-${esc(t.id)}">
      <span class="tv-card-poster" style="--pc:${seedColor((t.grupo || '') + (t.nombre || ''))}">
        ${url ? `<img class="tv-card-img" src="${esc(src)}" data-poster-url="${esc(url)}" alt="" loading="lazy" decoding="async">` : ''}
        <span class="tv-card-fallback">${esc(name)}</span>
        ${progressPct > 0 ? `<span class="tv-card-progress" aria-hidden="true"><span class="tv-card-progress-fill" style="width:${progressPct}%"></span></span>` : ''}
      </span>
      <span class="tv-card-title">${esc(name)}</span>
      <span class="tv-card-sub">${esc(sub)}</span>
    </button>`;
}

/** Carga con caché las carátulas de las tarjetas ya pintadas. */
export function hydrateCards(root) {
  root.querySelectorAll('img.tv-card-img').forEach(img => {
    img.onerror = () => img.remove();
    const url = img.getAttribute('data-poster-url');
    if (url) loadPoster(img, url);
  });
}

/** Asocia cada tarjeta con su título y la acción al pulsarla. */
export function bindCards(root, titles, onOpen) {
  const byId = new Map(titles.map(t => [String(t.id), t]));
  root.querySelectorAll('.tv-card[data-title]').forEach(card => {
    const t = byId.get(String(card.dataset.title));
    if (!t) return;
    card._titleData = t;
    card.onclick = () => onOpen(t, card);
  });
}
