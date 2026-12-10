// src/ui/skinSettings.js
// Ajustes de skin (menú del avatar → Apariencia → Skin).
//  1) showSkinSettings: elegir la skin de este dispositivo + botón «Configurar» de la skin elegida.
//  2) showSkinConfig: opciones propias de cada skin. Cada skin declara aquí SOLO los controles
//     que realmente le afectan (ver SKIN_CONFIGS), así una skin futura añade su entrada y listo.
//
// Qué afecta a cada skin (comprobado en el CSS):
//  - Predeterminada: resolución (zoom), escala de portadas y letras, escalas de los carruseles.
//  - Android TV: Inicio, categorías, carruseles y búsqueda se miden en vh/vw (se adaptan solos a la
//    TV), por eso las escalas de carrusel no le afectan. Las fichas, temporadas y el reproductor son
//    pantallas comunes: a ellas sí les afectan la resolución y la escala de portadas y letras.
import {
  modal, getDeviceSettings, getDeviceId, applyProfileScale, normalizeScaleIndex,
  UI_SCALE_LEVELS, CAROUSEL_POSTERS_SCALE_LEVELS, CAROUSEL_LOGOS_SCALE_LEVELS, PIXEL_ZOOM_LEVELS,
} from './settings.js';
import { applyDevicePixelZoom } from '../core/platform.js';
import { saveDeviceEntry } from '../settings/profileSync.js';
import { isFocusableShown } from './visibility.js';
import { revealInSheet } from './sheetScroll.js';
import { SKIN_OPTIONS, getDeviceSkin, setDeviceSkin, getTvWaves, setTvWaves } from '../skins/androidtv/tvSkinPrefs.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const skinLabel = id => SKIN_OPTIONS.find(o => o.id === id)?.label || id;

// Deslizadores disponibles. cssVar: variable que se previsualiza en vivo al moverlo.
// Es una función (no una constante) porque settings.js y este módulo se importan mutuamente:
// las tablas de niveles aún no existen mientras se evalúa este archivo.
const sliders = () => ({
  pixelZoom: { label: 'Resolución (zoom de pantalla)', levels: PIXEL_ZOOM_LEVELS },
  uiScale: { label: 'Portadas y letras', levels: UI_SCALE_LEVELS, cssVar: '--ui-scale' },
  carouselPostersScale: { label: 'Carrusel de portadas', levels: CAROUSEL_POSTERS_SCALE_LEVELS, cssVar: '--carousel-posters-scale' },
  carouselLogosScale: { label: 'Carrusel de logos', levels: CAROUSEL_LOGOS_SCALE_LEVELS, cssVar: '--carousel-logos-scale' },
});

/** Controles de cada skin, agrupados en bloques. */
const SKIN_CONFIGS = {
  default: {
    groups: [
      { legend: 'Pantalla', hint: 'Ajusta el tamaño general si la interfaz se ve muy grande o muy pequeña.', sliders: ['pixelZoom', 'uiScale'] },
      { legend: 'Carruseles de Películas y Series', sliders: ['carouselPostersScale', 'carouselLogosScale'] },
    ],
  },
  androidtv: {
    waves: true,
    groups: [
      {
        legend: 'Fichas, temporadas y reproductor',
        hint: 'Inicio, categorías y búsqueda se adaptan solos al televisor. Estos ajustes solo cambian las fichas, las temporadas y el reproductor.',
        sliders: ['pixelZoom', 'uiScale'],
      },
    ],
  },
};

function sliderValue(name, device) {
  if (name === 'pixelZoom') return device.pixelZoomIndex;
  return device[name];
}

function sliderHtml(name, device) {
  const s = sliders()[name];
  return `
    <label class="ui-scale-setting skin-slider">
      <span class="ui-scale-header"><span>${esc(s.label)}</span><strong class="ui-scale-value" data-value-for="${name}"></strong></span>
      <input name="${name}" type="range" class="settings-slider" min="0" max="${s.levels.length - 1}" step="1" value="${sliderValue(name, device)}" data-focusable>
      <span class="ui-scale-ticks">${s.levels.map(l => `<span>${esc(l.tickLabel || l.label)}</span>`).join('')}</span>
    </label>`;
}

/**
 * Mando: arriba/abajo recorren los controles en orden (los botones de skin cuentan como una sola
 * fila) sin salir del formulario; izquierda/derecha cambian de skin o mueven el deslizador.
 */
function attachFormNav(overlay, formSelector, initial) {
  const form = overlay.querySelector(formSelector);
  if (!form) return;
  const closeBtn = overlay.querySelector('[aria-label="Cerrar"]');
  const skinBtns = () => [...form.querySelectorAll('.skin-choice-btn')];
  const checkedSkin = () => skinBtns().find(b => b.getAttribute('aria-checked') === 'true') || skinBtns()[0];
  const stops = () => {
    const list = [];
    let skinAdded = false;
    for (const el of form.querySelectorAll('[data-focusable]')) {
      if (!isFocusableShown(el)) continue;
      if (el.classList.contains('skin-choice-btn')) {
        if (!skinAdded) { list.push('skin'); skinAdded = true; }
        continue;
      }
      list.push(el);
    }
    return list;
  };
  const go = el => {
    const target = el === 'skin' ? checkedSkin() : el;
    if (!target) return;
    target.focus({ preventScroll: true });
    revealInSheet(target, { root: overlay });
  };
  form.addEventListener('keydown', e => {
    const cur = document.activeElement;
    if (!form.contains(cur)) return;
    const isSkin = cur.classList.contains('skin-choice-btn');
    const isRange = cur.tagName === 'INPUT' && cur.type === 'range';
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (isRange) return; // el deslizador cambia de valor
      e.preventDefault();
      e.stopPropagation();
      if (isSkin) {
        const btns = skinBtns();
        const next = btns[btns.indexOf(cur) + (e.key === 'ArrowRight' ? 1 : -1)];
        if (next) { go(next); next.click(); } // en TV, moverse entre skins ya la selecciona
      }
      return;
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    const list = stops();
    const next = list[list.indexOf(isSkin ? 'skin' : cur) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) go(next);
    else if (e.key === 'ArrowUp') go(closeBtn);
  });
  closeBtn?.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    go(stops()[0]);
  });
  setTimeout(() => go(initial === 'skin' ? 'skin' : stops()[0]), 60);
}

/** Paso 1: elegir skin. El botón «Configurar» abre las opciones de la skin marcada. */
export function showSkinSettings(profile, sync, onChanged) {
  const current = getDeviceSkin();
  const { overlay, close } = modal('Skin', `
    <form class="skin-settings-form skin-pick-form">
      <fieldset class="settings-section">
        <legend class="settings-legend">Skin de este dispositivo</legend>
        <input type="hidden" name="skin" value="${current}">
        <div class="skin-choice" role="radiogroup" aria-label="Skin">
          ${SKIN_OPTIONS.map(o => `<button type="button" class="btn-ghost skin-choice-btn ${current === o.id ? 'is-checked' : ''}" data-focusable data-skin="${o.id}" role="radio" aria-checked="${current === o.id}">${esc(o.label)}</button>`).join('')}
        </div>
        <button type="button" class="btn-ghost skin-config-btn" data-focusable id="btn-skin-config"></button>
        <p class="settings-hint" id="skin-config-hint"></p>
      </fieldset>
      <p class="settings-status" role="status"></p>
      <div class="settings-actions"><button class="btn" data-focusable type="submit">Guardar en este dispositivo</button></div>
    </form>
  `, 'La skin se guarda solo para este equipo');

  const skinInput = overlay.querySelector('[name="skin"]');
  const configBtn = overlay.querySelector('#btn-skin-config');
  const configHint = overlay.querySelector('#skin-config-hint');
  const refreshConfigBtn = () => {
    const id = skinInput.value;
    configBtn.textContent = `Configurar ${skinLabel(id)}`;
    configHint.textContent = id === 'androidtv'
      ? 'Fondo animado y tamaño de fichas y reproductor.'
      : 'Resolución, tamaño de portadas y letras, y carruseles.';
  };
  overlay.querySelectorAll('.skin-choice-btn').forEach(btn => {
    btn.onclick = () => {
      skinInput.value = btn.dataset.skin;
      overlay.querySelectorAll('.skin-choice-btn').forEach(b => {
        const on = b === btn;
        b.setAttribute('aria-checked', String(on));
        b.classList.toggle('is-checked', on);
      });
      refreshConfigBtn();
    };
  });
  configBtn.onclick = () => showSkinConfig(profile, sync, onChanged, skinInput.value);
  refreshConfigBtn();
  attachFormNav(overlay, '.skin-pick-form', 'skin');

  overlay.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const skin = skinInput.value === 'androidtv' ? 'androidtv' : 'default';
    const changed = skin !== getDeviceSkin();
    setDeviceSkin(skin);
    saveDeviceEntry(profile, sync, getDeviceId(), { skin }, {}, 'skin');
    close();
    if (changed) onChanged?.(); // redibuja la portada con la skin elegida
  };
  return { overlay, close };
}

/** Paso 2: opciones de una skin concreta (solo las que le afectan). */
export function showSkinConfig(profile, sync, onChanged, skinId = getDeviceSkin()) {
  const conf = SKIN_CONFIGS[skinId] || SKIN_CONFIGS.default;
  const device = getDeviceSettings(profile);
  const original = {
    pixelZoom: device.pixelZoomIndex,
    uiScale: device.uiScale,
    carouselPostersScale: device.carouselPostersScale,
    carouselLogosScale: device.carouselLogosScale,
  };
  const wavesNow = getTvWaves();
  const wavesHtml = conf.waves ? `
      <fieldset class="settings-section">
        <legend class="settings-legend">Fondo</legend>
        <label class="settings-checkbox-label ${wavesNow ? 'is-checked' : ''}" data-focusable tabindex="0" role="checkbox" aria-checked="${wavesNow}">
          <input type="checkbox" name="tvWaves" ${wavesNow ? 'checked' : ''}>
          <div class="settings-radio-info">
            <strong>Fondo animado</strong>
            <small>Ondas de color detrás del Inicio. Apágalo si el televisor va lento.</small>
          </div>
        </label>
      </fieldset>` : '';
  const groupsHtml = conf.groups.map(g => `
      <fieldset class="settings-section">
        <legend class="settings-legend">${esc(g.legend)}</legend>
        ${g.hint ? `<p class="settings-hint">${esc(g.hint)}</p>` : ''}
        ${g.sliders.map(n => sliderHtml(n, device)).join('')}
      </fieldset>`).join('');

  let saved = false;
  // Si se cierra sin guardar se deshace la vista previa
  const restore = () => {
    if (saved) return;
    applyProfileScale(profile);
    applyDevicePixelZoom();
  };
  const { overlay, close } = modal(`Configurar ${skinLabel(skinId)}`, `
    <form class="skin-settings-form skin-config-form">
      ${wavesHtml}
      ${groupsHtml}
      <p class="settings-status" role="status"></p>
      <div class="settings-actions"><button class="btn" data-focusable type="submit">Guardar en este dispositivo</button></div>
    </form>
  `, 'Se guarda solo para este equipo', restore);

  const form = overlay.querySelector('form');
  const used = conf.groups.flatMap(g => g.sliders);
  for (const name of used) {
    const input = form.elements[name];
    const out = overlay.querySelector(`[data-value-for="${name}"]`);
    const { levels, cssVar } = sliders()[name];
    const update = () => {
      const idx = Math.max(0, Math.min(levels.length - 1, Number(input.value) || 0));
      out.textContent = levels[idx].label;
      if (name === 'pixelZoom') applyDevicePixelZoom(levels[idx].value);
      else {
        document.documentElement.style.setProperty(cssVar, String(levels[idx].scale));
        if (name === 'uiScale') document.documentElement.setAttribute('data-ui-scale', levels[idx].id);
      }
    };
    input.addEventListener('input', update);
    update();
  }

  const wavesLabel = overlay.querySelector('.settings-checkbox-label');
  wavesLabel?.addEventListener('click', e => {
    if (e.target.tagName === 'INPUT') return;
    e.preventDefault();
    const cb = wavesLabel.querySelector('input');
    cb.checked = !cb.checked;
    wavesLabel.setAttribute('aria-checked', String(cb.checked));
    wavesLabel.classList.toggle('is-checked', cb.checked);
  });
  wavesLabel?.querySelector('input')?.addEventListener('change', e => {
    wavesLabel.setAttribute('aria-checked', String(e.target.checked));
    wavesLabel.classList.toggle('is-checked', e.target.checked);
  });
  attachFormNav(overlay, '.skin-config-form');

  form.onsubmit = e => {
    e.preventDefault();
    const val = name => (used.includes(name) ? Number(form.elements[name].value) : original[name]);
    const uiScale = normalizeScaleIndex(val('uiScale'), device.uiScale);
    const carouselPostersScale = normalizeScaleIndex(val('carouselPostersScale'), device.carouselPostersScale);
    const carouselLogosScale = normalizeScaleIndex(val('carouselLogosScale'), device.carouselLogosScale);
    const zoomIdx = Math.max(0, Math.min(PIXEL_ZOOM_LEVELS.length - 1, val('pixelZoom') || 0));
    const pixelZoom = PIXEL_ZOOM_LEVELS[zoomIdx].value;
    try {
      localStorage.setItem('tgvideo_device_scale', String(uiScale));
      localStorage.setItem('tgvideo_device_carousel_posters_scale', String(carouselPostersScale));
      localStorage.setItem('tgvideo_device_carousel_logos_scale', String(carouselLogosScale));
      localStorage.setItem('tgvideo_device_pixel_zoom', String(pixelZoom));
      localStorage.setItem(`tgvideo_scale_${profile.id}`, String(uiScale));
    } catch (_) {}
    const patch = {
      ui_scale: uiScale,
      carousel_posters_scale: carouselPostersScale,
      carousel_logos_scale: carouselLogosScale,
      pixel_zoom: pixelZoom,
    };
    let wavesChanged = false;
    if (conf.waves) {
      const tvWaves = !!form.elements.tvWaves?.checked;
      wavesChanged = tvWaves !== wavesNow;
      setTvWaves(tvWaves);
      patch.tv_waves = tvWaves;
    }
    saveDeviceEntry(profile, sync, getDeviceId(), patch, { ui_scale: uiScale }, `ajustes de la skin ${skinLabel(skinId)}`);
    saved = true;
    applyDevicePixelZoom(pixelZoom);
    applyProfileScale(profile);
    close();
    if (wavesChanged && getDeviceSkin() === 'androidtv') onChanged?.(); // el fondo se monta con la portada
  };
  return { overlay, close };
}
