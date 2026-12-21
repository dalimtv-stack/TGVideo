// src/ui/settings.js
import { isAndroidTV } from '../core/platform.js';
import { isDevLogEnabled, setDevLogEnabled, startDevLogging, stopDevLogging, uploadDevLog } from '../utils/devLogger.js';
import { getGlobalConfig, getTmdbKey, getFanartKey, getTvdbKey, getTvdbPin, getCacheMaxMb, saveGlobalConfig } from '../settings/global.js';
import { validateTvdbKey, clearTvdbCache } from '../metadata/tvdb.js';
import { validateFanartKey } from '../metadata/fanart.js';
import { loadProgress } from '../player/progress.js';
import { getPosterCacheStats, optimizePosterCache, clearPosterCache, loadPoster } from '../metadata/posterCache.js';
import { getDevicePosterSize, getDevicePosterQuality, setDevicePosterSettings, resolveDevicePlayer, getDeviceBufferSettings, setDeviceBufferSettings, BUFFER_START_SECONDS, BUFFER_DISK_MB } from '../settings/device.js';
import { getTelegramAccountType, setTelegramAccountType } from '../settings/account.js';
import { pruneOverrides, getOverridesSizeBytes } from '../metadata/overrides.js';
import { patchRemoteProfile, saveDeviceEntry } from '../settings/profileSync.js';
import { isFocusableShown } from './visibility.js';
import { isStreamDiagEnabled, setStreamDiagEnabled, isBenchPending, setBenchPending } from '../player/streamDiag.js';
import { openSelectPicker } from './tvSelect.js';
import { showSkinSettings } from './skinSettings.js';
import { revealInSheet } from './sheetScroll.js';
import { getLoadMode, setLoadMode, LOAD_MODES, LOAD_MODE_PROFILES } from '../settings/loadMode.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const UI_SCALE_LEVELS = [
  { id: '-5', label: '-5', tickLabel: '-5', scale: 0.60 },
  { id: '-4', label: '-4', tickLabel: '-4', scale: 0.72 },
  { id: '-3', label: '-3', tickLabel: '-3', scale: 0.85 },
  { id: '-2', label: '-2', tickLabel: '-2', scale: 1.00 },
  { id: '-1', label: '-1', tickLabel: '-1', scale: 1.16 },
  { id: '0', label: '0 (predeterminado)', tickLabel: '0', scale: 1.32 },
  { id: '1', label: '1', tickLabel: '1', scale: 1.48 },
  { id: '2', label: '2', tickLabel: '2', scale: 1.64 },
  { id: '3', label: '3', tickLabel: '3', scale: 1.80 },
  { id: '4', label: '4', tickLabel: '4', scale: 1.96 },
  { id: '5', label: '5', tickLabel: '5', scale: 2.12 },
];

export function normalizeScaleIndex(value, fallback = 5) {
  if (value === null || value === undefined || value === '') return fallback;
  if (value === 'diminuto') return 0;
  if (value === 'muy-pequeno') return 1;
  if (value === 'pequeno') return 2;
  if (value === 'normal') return 3;
  if (value === 'grande' || value === 'muy-grande') return 4;
  if (value === 'gigante' || value === 'enorme') return 5;
  const num = Number(value);
  if (Number.isFinite(num)) {
    if (num < 0) {
      const byNegativeId = UI_SCALE_LEVELS.findIndex(level => level.id === String(Math.round(num)));
      if (byNegativeId !== -1) return byNegativeId;
    }
    if (num >= 0 && num < UI_SCALE_LEVELS.length) {
      return Math.round(num);
    }
  }
  const foundById = UI_SCALE_LEVELS.findIndex(level => level.id === String(value));
  if (foundById !== -1) return foundById;
  return fallback;
}

export const CAROUSEL_POSTERS_SCALE_LEVELS = UI_SCALE_LEVELS.map(level => ({
  ...level,
  scale: Number((level.scale * 1.3865).toFixed(4)),
}));

export const CAROUSEL_LOGOS_SCALE_LEVELS = [
  { id: '-5', label: '-5', tickLabel: '-5', scale: 0.65 },
  { id: '-4', label: '-4', tickLabel: '-4', scale: 0.72 },
  { id: '-3', label: '-3', tickLabel: '-3', scale: 0.80 },
  { id: '-2', label: '-2', tickLabel: '-2', scale: 0.88 },
  { id: '-1', label: '-1', tickLabel: '-1', scale: 0.94 },
  { id: '0', label: '0 (predeterminado)', tickLabel: '0', scale: 1.00 },
  { id: '1', label: '1', tickLabel: '1', scale: 1.08 },
  { id: '2', label: '2', tickLabel: '2', scale: 1.16 },
  { id: '3', label: '3', tickLabel: '3', scale: 1.25 },
  { id: '4', label: '4', tickLabel: '4', scale: 1.35 },
  { id: '5', label: '5', tickLabel: '5', scale: 1.50 },
];

export const PIXEL_ZOOM_LEVELS = [
  { id: 'auto', label: 'Automático (según pantalla)', tickLabel: 'Auto', value: 'auto' },
  { id: '60', label: '60% (Muy compacto)', tickLabel: '60%', value: 0.60 },
  { id: '67', label: '67% (Compacto)', tickLabel: '67%', value: 0.67 },
  { id: '75', label: '75% (Equilibrado TV)', tickLabel: '75%', value: 0.75 },
  { id: '85', label: '85% (Medio)', tickLabel: '85%', value: 0.85 },
  { id: '100', label: '100% (Nativo sin zoom)', tickLabel: '100%', value: 1.0 },
  { id: '115', label: '115% (Grande)', tickLabel: '115%', value: 1.15 },
];

function normalizePixelZoomIndex(value, fallback = 0) {
  if (value === 'auto' || value === null || value === undefined) return 0;
  const num = typeof value === 'number' ? value : parseFloat(value);
  if (isNaN(num)) return fallback;
  let bestIdx = 0;
  let minDiff = Infinity;
  for (let i = 1; i < PIXEL_ZOOM_LEVELS.length; i++) {
    const diff = Math.abs(PIXEL_ZOOM_LEVELS[i].value - num);
    if (diff < minDiff) {
      minDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function getDeviceId() {
  if (typeof localStorage === 'undefined') return 'device_default';
  let devId = localStorage.getItem('tgvideo_device_id');
  if (!devId) {
    devId = 'dev_' + Math.random().toString(36).slice(2, 9) + '_' + Date.now().toString(36);
    localStorage.setItem('tgvideo_device_id', devId);
  }
  return devId;
}

export function getDeviceSettings(profile) {
  const deviceId = getDeviceId();
  const devProfile = profile?.devices?.[deviceId] || {};
  const localPlayer = typeof localStorage !== 'undefined' ? localStorage.getItem('tgvideo_device_player') : null;
  const legacyLocalPlayer = typeof localStorage !== 'undefined' && profile?.id ? localStorage.getItem(`tgvideo_player_${profile.id}`) : null;
  const localSkip = typeof localStorage !== 'undefined' ? localStorage.getItem('tgvideo_device_skip') : null;
  const legacyLocalSkip = typeof localStorage !== 'undefined' && profile?.id ? localStorage.getItem(`tgvideo_skip_${profile.id}`) : null;

  // En Android TV / Fire TV, resetear valores heredados de escritorio si no han sido calibrados expresamente
  if (typeof window !== 'undefined' && isAndroidTV()) {
    if (localStorage.getItem('tgvideo_tv_scale_calibrated') !== 'v3') {
      localStorage.removeItem('tgvideo_device_scale');
      localStorage.setItem('tgvideo_tv_scale_calibrated', 'v3');
    }
  }

  const localScale = typeof localStorage !== 'undefined' ? localStorage.getItem('tgvideo_device_scale') : null;
  const legacyLocalScale = typeof localStorage !== 'undefined' && profile?.id ? localStorage.getItem(`tgvideo_scale_${profile.id}`) : null;

  const isAndroidApp = typeof window !== 'undefined' &&
    (window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
  const chosenPlayer = resolveDevicePlayer({
    localPlayer, legacyLocalPlayer, devicePlayer: devProfile.player,
    profilePlayer: profile?.player, androidApp: Boolean(isAndroidApp),
  });

  // Escala predeterminada: 0 (Enorme, escala 1.32)
  let defaultScaleIndex = 5; // '0 (predeterminado - valores actuales de Enorme 1.32)'

  // Se prioriza la escala específica de este hardware (localStorage o perfil bajo deviceId)
  const deviceSpecificScale = devProfile.ui_scale ?? localScale;
  const resolvedScale = (deviceSpecificScale !== null && deviceSpecificScale !== undefined)
    ? normalizeScaleIndex(deviceSpecificScale, defaultScaleIndex)
    : defaultScaleIndex;

  const localPostersScale = typeof localStorage !== 'undefined' ? localStorage.getItem('tgvideo_device_carousel_posters_scale') : null;
  const postersScale = devProfile.carousel_posters_scale ?? localPostersScale ?? 5;
  const localLogosScale = typeof localStorage !== 'undefined' ? localStorage.getItem('tgvideo_device_carousel_logos_scale') : null;
  const logosScale = devProfile.carousel_logos_scale ?? localLogosScale ?? 5;

  const localPixelZoom = typeof localStorage !== 'undefined' ? localStorage.getItem('tgvideo_device_pixel_zoom') : null;
  const devPixelZoom = devProfile.pixel_zoom ?? localPixelZoom ?? 'auto';
  const resolvedPixelZoomIdx = normalizePixelZoomIndex(devPixelZoom, 0);

  return {
    deviceId,
    player: chosenPlayer,
    skipSeconds: Number(devProfile.skip_seconds || localSkip || profile?.skip_seconds || legacyLocalSkip || 10),
    uiScale: resolvedScale,
    carouselPostersScale: normalizeScaleIndex(postersScale, 5),
    carouselLogosScale: normalizeScaleIndex(logosScale, 5),
    pixelZoom: devPixelZoom,
    pixelZoomIndex: resolvedPixelZoomIdx,
    posterSize: getDevicePosterSize(),
    posterQuality: getDevicePosterQuality(),
  };
}

/** ¿Está el control en la botonera fija (sticky) del final de un formulario? */
function isStickyFooterItem(el) {
  const bar = el.closest?.('.settings-actions');
  if (!bar) return false;
  try { return getComputedStyle(bar).position === 'sticky'; } catch (_) { return false; }
}

export function applyProfileScale(profile) {
  const dev = getDeviceSettings(profile);
  const rawIdx = dev.uiScale;
  const validIdx = Math.max(0, Math.min(UI_SCALE_LEVELS.length - 1, isNaN(rawIdx) ? 5 : rawIdx));
  const conf = UI_SCALE_LEVELS[validIdx];
  if (typeof document !== 'undefined') {
    document.documentElement.style.setProperty('--ui-scale', String(conf.scale));
    document.documentElement.setAttribute('data-ui-scale', conf.id);
    const rawPosterIdx = dev.carouselPostersScale;
    const posterIdx = Math.max(0, Math.min(CAROUSEL_POSTERS_SCALE_LEVELS.length - 1, isNaN(rawPosterIdx) ? 5 : rawPosterIdx));
    const rawLogoIdx = dev.carouselLogosScale;
    const logoIdx = Math.max(0, Math.min(CAROUSEL_LOGOS_SCALE_LEVELS.length - 1, isNaN(rawLogoIdx) ? 5 : rawLogoIdx));
    document.documentElement.style.setProperty('--carousel-posters-scale', String(CAROUSEL_POSTERS_SCALE_LEVELS[posterIdx].scale));
    document.documentElement.style.setProperty('--carousel-logos-scale', String(CAROUSEL_LOGOS_SCALE_LEVELS[logoIdx].scale));
  }
  return validIdx;
}

// Carga dinámica de imágenes de avatares desde public/avatares/ usando Vite import.meta.glob
const avatarModules = import.meta.glob('/public/avatares/*.{png,jpg,jpeg,webp,svg,gif,avif,PNG,JPG,JPEG,WEBP,SVG,GIF,AVIF}', { eager: true });

function formatAvatarName(file) {
  const customNames = {
    'elfo-navidad.png': 'Elfo de Navidad',
    'carmen-sandiego.png': 'Carmen Sandiego',
    'lucifer.png': 'Lucifer',
  };
  const lower = file.toLowerCase();
  if (customNames[lower]) return customNames[lower];

  const base = file.replace(/\.[^.]+$/, '').replace(/[-_.]+/g, ' ').trim();
  return base
    .split(' ')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function getAvailableAvatars() {
  const entries = Object.keys(avatarModules || {});
  const images = entries.map(path => {
    const file = path.replace(/^.*[\\/]/, '');
    return {
      id: file,
      name: formatAvatarName(file),
      type: 'image',
      file: file,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));

  const emojis = [
    { id: '👤', name: 'Usuario', type: 'emoji' },
    { id: '🙂', name: 'Sonrisa', type: 'emoji' },
    { id: '🎬', name: 'Cine', type: 'emoji' },
    { id: '🌟', name: 'Estrella', type: 'emoji' },
    { id: '🐱', name: 'Gato', type: 'emoji' },
  ];

  return [...images, ...emojis];
}

export const AVAILABLE_AVATARS = getAvailableAvatars();

export function profileAvatar(profile) {
  const av = profile?.avatar;
  if (!av) return esc((profile?.name || '?')[0].toUpperCase());
  if (typeof av === 'string' && (/\.(png|jpg|jpeg|webp|svg|gif|avif)$/i.test(av) || av.includes('/'))) {
    const cleanFile = av.replace(/^\/?(avatares\/)?/, '');
    return `<img src="/avatares/${esc(encodeURI(cleanFile))}" class="avatar-img" alt="${esc(profile.name || '')}" onerror="this.style.display='none';this.parentElement.textContent='👤';" />`;
  }
  return ['👤', '🙂', '🎬', '🌟', '🐱'].includes(av) ? av : esc((profile?.name || '?')[0].toUpperCase());
}

import { pickAvatar } from './avatarCarousel.js';
import { stampProfileFields } from '../sync/profileFields.js';

export function modal(title, body, subtitle = '', onClose = null) {
  const previousFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'settings-overlay';
  // Abierto desde el panel "Perfil y ajustes": usa el estilo del panel
  // (hoja lateral en la skin Android TV, diálogo con el mismo aspecto en la predeterminada)
  if (document.querySelector('.settings-overlay.tvp')) overlay.classList.add('tv-sheet');
  const subtitleHtml = subtitle ? `<div class="modal-subtitle" style="font-size:0.85rem;color:#aaa;margin-top:0.35rem;font-weight:normal;word-break:break-word;">${subtitle}</div>` : '';
  overlay.innerHTML = `<section class="settings-dialog" role="dialog" aria-modal="true" aria-label="${esc(title)}"><header style="align-items:flex-start;"><div><h2 style="font-size:1.15rem;word-break:break-all;line-height:1.35;">${esc(title)}</h2>${subtitleHtml}</div><button class="btn-icon" data-focusable aria-label="Cerrar">×</button></header>${body}</section>`;
  document.body.append(overlay);
  const close = () => { overlay.remove(); previousFocus?.focus({ preventScroll: true }); onClose?.(); };
  overlay.querySelector('[aria-label="Cerrar"]').onclick = close;
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.addEventListener('keydown', e => {
    const isBackKey = ['Escape', 'GoBack', 'Back'].includes(e.key) || e.keyCode === 4 ||
      (e.key === 'Backspace' && !['INPUT', 'TEXTAREA'].includes(e.target.tagName));
    if (isBackKey) {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === 'Tab') {
      const items = [...overlay.querySelectorAll('button, input, select')].filter(el => !el.disabled);
      const first = items[0], last = items.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    }
    // El D-Pad queda dentro del diálogo, permitiendo subir/bajar entre campos e inputs
    const isTextInput = ['INPUT', 'TEXTAREA'].includes(e.target.tagName);
    const isAvatarGrid = document.activeElement?.closest('.avatar-grid');

    if (isAvatarGrid && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      const gridItems = [...isAvatarGrid.querySelectorAll('[data-focusable]')].filter(el => !el.disabled && el.offsetParent);
      const idx = gridItems.indexOf(document.activeElement);
      if (idx !== -1) {
        const cols = 4;
        const targetIdx = e.key === 'ArrowUp' ? idx - cols : idx + cols;
        if (targetIdx >= 0 && targetIdx < gridItems.length) {
          e.preventDefault();
          e.stopPropagation();
          gridItems[targetIdx].focus({ preventScroll: true });
          revealInSheet(gridItems[targetIdx], { root: overlay });
          return;
        }
      }
    }

    const cur = document.activeElement;
    const isRange = cur?.tagName === 'INPUT' && cur?.type === 'range';
    const isOkKey = e.key === 'Enter' || e.key === ' ' || e.key === 'Select' || e.keyCode === 13 || e.keyCode === 23;

    if (isOkKey) {
      if (cur?.classList.contains('settings-radio-label')) {
        e.preventDefault();
        e.stopPropagation();
        const radio = cur.querySelector('input[type="radio"]');
        if (radio) {
          radio.checked = true;
          overlay.querySelectorAll('.settings-radio-label').forEach(l => {
            const r = l.querySelector('input[type="radio"]');
            const isCh = Boolean(r?.checked);
            l.setAttribute('aria-checked', String(isCh));
            l.classList.toggle('is-checked', isCh);
          });
          radio.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          // Opciones tipo botón sin <input> (p. ej. «Configurar Novedades»): con el mando el OK
          // se cortaba aquí y su onclick nunca llegaba a ejecutarse.
          cur.click();
        }
        return;
      }
      if (cur?.classList.contains('settings-checkbox-label')) {
        e.preventDefault();
        e.stopPropagation();
        const cb = cur.querySelector('input[type="checkbox"]');
        if (cb) {
          cb.checked = !cb.checked;
          cur.setAttribute('aria-checked', String(cb.checked));
          cur.classList.toggle('is-checked', cb.checked);
          cb.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return;
      }
      if (cur?.tagName === 'SELECT') {
        e.preventDefault();
        e.stopPropagation();
        openSelectPicker(cur);
        return;
      }
    }

    const dirMap = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
    const dir = dirMap[e.key];
    if (!dir) return;

    if (isTextInput && (dir === 'left' || dir === 'right')) return;
    if (isRange && (dir === 'left' || dir === 'right')) return;

    const items = [...overlay.querySelectorAll('[data-focusable]')].filter(isFocusableShown);
    if (!items.length) return;

    const curRect = cur?.getBoundingClientRect?.();
    if (!cur || !curRect || !items.includes(cur)) {
      items[0].focus({ preventScroll: true });
      return;
    }

    const c = { x: curRect.left + curRect.width / 2, y: curRect.top + curRect.height / 2 };
    let best = null;
    let bestScore = Infinity;
    const isHoriz = dir === 'left' || dir === 'right';

    // Botonera fija abajo (Guardar, Estado…): en TV queda pegada encima del contenido que se desplaza.
    // Antes competía por geometría con las opciones que quedaban debajo y el mando se las saltaba
    // (p. ej. «Tamaño del archivo temporal» o «Salto» en Reproducción). Ahora solo se entra en ella
    // al bajar desde la última opción, y al subir se vuelve a donde se estaba.
    const footer = items.filter(isStickyFooterItem);
    const content = items.filter(el => !footer.includes(el));
    const curInFooter = footer.includes(cur);
    if (curInFooter && dir === 'up') {
      const back = overlay._beforeFooter && content.includes(overlay._beforeFooter) ? overlay._beforeFooter : content.at(-1);
      if (back) {
        e.preventDefault();
        e.stopPropagation();
        back.focus({ preventScroll: true });
        revealInSheet(back, { root: overlay });
      }
      return;
    }
    if (curInFooter && dir === 'down') { e.preventDefault(); e.stopPropagation(); return; }
    const pool = curInFooter ? footer : content;

    for (const el of pool) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      const p = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      const dx = p.x - c.x;
      const dy = p.y - c.y;

      if (dir === 'left' && dx >= -4) continue;
      if (dir === 'right' && dx <= 4) continue;
      if (dir === 'up' && dy >= -4) continue;
      if (dir === 'down' && dy <= 4) continue;

      const yOverlap = Math.max(0, Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top));
      const xOverlap = Math.max(0, Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left));

      let score;
      if (isHoriz) {
        const sameRow = yOverlap > Math.min(curRect.height, r.height) * 0.2;
        score = Math.abs(dx) + Math.abs(dy) * 2 + (sameRow ? 0 : 2500);
      } else {
        const sameCol = xOverlap > Math.min(curRect.width, r.width) * 0.2;
        score = Math.abs(dy) + Math.abs(dx) * 2.5 + (sameCol ? 0 : 2500);
      }

      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }

    if (!best) {
      if (dir === 'up') {
        const above = pool.filter(el => el.getBoundingClientRect().bottom <= curRect.top + 4);
        if (above.length) {
          best = above.reduce((cClosest, el) => {
            const d = curRect.top - el.getBoundingClientRect().bottom;
            return (!cClosest || d < cClosest.d) ? { el, d } : cClosest;
          }, null)?.el;
        } else {
          best = overlay.querySelector('[aria-label="Cerrar"]');
        }
      } else if (dir === 'down' && !curInFooter) {
        const below = pool.filter(el => el.getBoundingClientRect().top >= curRect.bottom - 4);
        if (below.length) {
          best = below.reduce((cClosest, el) => {
            const d = el.getBoundingClientRect().top - curRect.bottom;
            return (!cClosest || d < cClosest.d) ? { el, d } : cClosest;
          }, null)?.el;
        } else if (footer.length) {
          // Última opción: se baja a la botonera, al botón más cercano en horizontal (o al principal)
          best = footer.reduce((cClosest, el) => {
            const r = el.getBoundingClientRect();
            const d = Math.abs(r.left + r.width / 2 - c.x);
            return (!cClosest || d < cClosest.d) ? { el, d } : cClosest;
          }, null)?.el;
          overlay._beforeFooter = cur;
        }
      }
    }

    if (best && best !== cur) {
      e.preventDefault();
      e.stopPropagation();
      best.focus({ preventScroll: true });
      revealInSheet(best, { root: overlay });
    }
  });

  // Desde el panel: el foco empieza en el contenido (opción marcada o primer control), no en la X
  const sheetFocus = () => overlay.classList.contains('tv-sheet')
    ? ([...overlay.querySelectorAll('.settings-radio-label.is-checked, .settings-radio-label[aria-checked="true"]')].find(isFocusableShown) ||
       [...overlay.querySelectorAll('.settings-dialog > :not(header) [data-focusable]')].find(isFocusableShown))
    : null;
  const initialFocus = sheetFocus() || overlay.querySelector('input[data-focusable], button[data-focusable]') || overlay.querySelector('button');
  initialFocus?.focus({ preventScroll: true });
  // La opción marcada puede estar más abajo del hueco visible (p. ej. un reproductor al final)
  requestAnimationFrame(() => {
    if (overlay.contains(document.activeElement)) revealInSheet(document.activeElement, { root: overlay, smooth: false });
  });
  // Quien abre el modal puede ocultar bloques justo después (filterSections): se recoloca el foco
  if (overlay.classList.contains('tv-sheet')) {
    setTimeout(() => {
      const cur = document.activeElement;
      if (overlay.contains(cur) && isFocusableShown(cur)) return;
      const next = sheetFocus();
      next?.focus({ preventScroll: true });
      if (next) revealInSheet(next, { root: overlay, smooth: false });
    }, 0);
  }
  return { overlay, close };
}

/** Muestra solo los bloques (fieldset[data-sec]) pedidos; devuelve true si se filtró algo. */
function filterSections(overlay, only) {
  if (!Array.isArray(only) || !only.length) return false;
  overlay.querySelectorAll('fieldset[data-sec]').forEach(fs => {
    if (!only.includes(fs.dataset.sec)) fs.style.display = 'none';
  });
  return true;
}

export async function showProfileMenu({ profile, sync, onSwitch, onChanged, onGlobalChanged, onOpenAdmin, libraryTitles = [] }) {
  // Mismo panel organizado por secciones en todas las skins (src/ui/settingsPanel.js)
  const { showSettingsPanel } = await import('./settingsPanel.js');
  return showSettingsPanel({ profile, sync, onSwitch, onChanged, onGlobalChanged, onOpenAdmin, libraryTitles });
}

// 4. Ajustes de desarrollador: Registro de log en Telegram (cada 60 segundos)
export function developerSettings(profile, sync) {
  const isEnabled = isDevLogEnabled();

  const { overlay, close } = modal('Desarrollador', `
    <form class="developer-settings-form">
      <fieldset class="settings-section">
        <legend class="settings-legend">Depuración y Diagnóstico</legend>
        <label class="settings-checkbox-label" data-focusable tabindex="0" style="display:flex;align-items:flex-start;gap:0.75rem;padding:0.85rem;cursor:pointer;border-radius:6px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);">
          <input type="checkbox" name="dev_log" ${isEnabled ? 'checked' : ''} style="width:20px;height:20px;margin-top:2px;cursor:pointer;">
          <div style="display:flex;flex-direction:column;gap:0.3rem;">
            <strong style="color:#fff;font-size:0.95rem;">Log de depuración en Telegram</strong>
            <small style="color:rgba(255,255,255,0.7);font-size:0.82rem;line-height:1.35;">
              Guarda el log de la app cada 60 segundos en el canal de Telegram <code>Perfiles::TGVideo::tgstorage</code>. <em>Solo se guarda si esta casilla está marcada.</em>
            </small>
          </div>
        </label>
        <label class="settings-checkbox-label" data-focusable tabindex="0" style="display:flex;align-items:flex-start;gap:0.75rem;padding:0.85rem;margin-top:0.6rem;cursor:pointer;border-radius:6px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);">
          <input type="checkbox" name="stream_diag" ${isStreamDiagEnabled() ? 'checked' : ''} style="width:20px;height:20px;margin-top:2px;cursor:pointer;">
          <div style="display:flex;flex-direction:column;gap:0.3rem;">
            <strong style="color:#fff;font-size:0.95rem;">Mostrar velocidad en el reproductor</strong>
            <small style="color:rgba(255,255,255,0.7);font-size:0.82rem;line-height:1.35;">Panel arriba a la derecha con la velocidad real de Telegram, el búfer por delante y las esperas del reproductor.</small>
          </div>
        </label>
        <label class="settings-checkbox-label" data-focusable tabindex="0" style="display:flex;align-items:flex-start;gap:0.75rem;padding:0.85rem;margin-top:0.6rem;cursor:pointer;border-radius:6px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);">
          <input type="checkbox" name="stream_bench" ${isBenchPending() ? 'checked' : ''} style="width:20px;height:20px;margin-top:2px;cursor:pointer;">
          <div style="display:flex;flex-direction:column;gap:0.3rem;">
            <strong style="color:#fff;font-size:0.95rem;">Prueba de velocidad en el próximo vídeo</strong>
            <small style="color:rgba(255,255,255,0.7);font-size:0.82rem;line-height:1.35;">10 s después de abrir un vídeo mide la velocidad con 1, 2, 4, 8 y 12 descargas a la vez (unos 40 s). Pausa el vídeo mientras mide. Se desmarca sola.</small>
          </div>
        </label>
      </fieldset>

      <p class="settings-status" role="status" style="margin-top:0.75rem;font-size:0.85rem;color:#4ade80;display:none;"></p>

      <div class="settings-actions" style="margin-top:1.5rem;display:flex;flex-wrap:wrap;gap:0.75rem;justify-content:flex-end;">
        <button type="button" class="btn-ghost" data-focusable id="btn-send-log-now">Enviar log ahora</button>
        <button type="submit" class="btn" data-focusable>Guardar</button>
      </div>
    </form>
  `, 'Herramientas de depuración de TGVideo');

  const form = overlay.querySelector('form');
  const statusEl = overlay.querySelector('.settings-status');

  overlay.querySelector('#btn-send-log-now').onclick = async () => {
    if (statusEl) {
      statusEl.style.display = 'block';
      statusEl.style.color = '#93c5fd';
      statusEl.textContent = 'Enviando log a Telegram…';
    }
    try {
      await uploadDevLog({
        getClient: typeof window !== 'undefined' && window.tg?.getClient,
        peerOf: typeof window !== 'undefined' && window.tg?.peerOf,
        profile,
        sync
      });
      if (statusEl) {
        statusEl.style.color = '#4ade80';
        statusEl.textContent = '✓ Log enviado con éxito al canal Perfiles::TGVideo::tgstorage';
      }
    } catch (err) {
      if (statusEl) {
        statusEl.style.color = '#f87171';
        statusEl.textContent = 'Error al enviar log: ' + (err?.message || err);
      }
    }
  };

  form.onsubmit = (e) => {
    e.preventDefault();
    const enabled = form.elements.dev_log.checked;
    setDevLogEnabled(enabled);
    setStreamDiagEnabled(form.elements.stream_diag.checked);
    setBenchPending(form.elements.stream_bench.checked);
    if (enabled) {
      startDevLogging({
        getClient: typeof window !== 'undefined' && window.tg?.getClient,
        peerOf: typeof window !== 'undefined' && window.tg?.peerOf,
        profile,
        sync
      });
    } else {
      stopDevLogging();
    }
    close();
  };
}

// 1. Ajustes de perfil: Nombre y Avatar
export function profileSettings(profile, sync, onChanged) {
  let selectedAvatar = profile.avatar || '👤';

  const { overlay, close } = modal('Ajustes de perfil', `
    <form class="profile-settings-form">
      <div class="settings-fields">
        <label>Nombre
          <input name="name" value="${esc(profile.name)}" required maxlength="60" data-focusable autocomplete="off">
        </label>
        <div class="settings-avatar-section">
          <div class="settings-avatar-row">
            <div class="avatar" id="avatar-preview">${profileAvatar({ avatar: selectedAvatar, name: profile.name })}</div>
            <button type="button" class="btn-ghost" data-focusable id="btn-change-avatar">Cambiar avatar</button>
          </div>
          <input type="hidden" name="avatar" value="${esc(selectedAvatar)}">
        </div>
      </div>

      <p class="settings-status" role="status"></p>
      <div class="settings-actions" style="margin-top:1.25rem;">
        <button class="btn" data-focusable type="submit">Guardar perfil</button>
      </div>
    </form>
  `, 'Configura el nombre y el avatar de este perfil');

  const avatarInput = overlay.querySelector('input[name="avatar"]');
  overlay.querySelector('#btn-change-avatar').onclick = async () => {
    const nameNow = overlay.querySelector('input[name="name"]').value.trim() || profile.name;
    const picked = await pickAvatar({ name: nameNow, current: selectedAvatar, title: 'Cambiar avatar', confirmLabel: 'Elegir' });
    if (picked === null) return;
    selectedAvatar = picked;
    if (avatarInput) avatarInput.value = picked;
    overlay.querySelector('#avatar-preview').innerHTML = profileAvatar({ avatar: picked, name: nameNow });
  };

  overlay.querySelector('form').onsubmit = async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const name = form.elements.name.value.trim();
    if (!name) return;
    const avatar = selectedAvatar;

    profile.name = name;
    profile.avatar = avatar;

    close();
    onChanged();

    // Sincronizar en segundo plano con Telegram (cola secuencial: no pisa otros ajustes guardados)
    stampProfileFields(profile, ['name', 'avatar']);
    const stamps = profile.fields_updated_at;
    patchRemoteProfile(profile, sync, remoteProfile => ({
      ...remoteProfile, name, avatar,
      fields_updated_at: { ...(remoteProfile.fields_updated_at || {}), name: stamps.name, avatar: stamps.avatar },
    }), 'nombre/avatar del perfil');
  };
}

// 2. Ajustes de dispositivo: Reproductor, salto y tamaño de interfaz
// Ajustes de cuenta: Configuración de la cuenta Telegram (Normal / Premium) compartida para todos los dispositivos y perfiles
export async function accountSettings(sync, onGlobalChanged) {
  let detectedType = null;
  let meInfo = null;
  try {
    const client = typeof window !== 'undefined' && window.tg?.getClient ? await window.tg.getClient() : null;
    if (client && typeof client.getMe === 'function') {
      meInfo = await client.getMe();
      if (meInfo && typeof meInfo.premium === 'boolean') {
        detectedType = meInfo.premium ? 'premium' : 'normal';
      }
    }
  } catch (_) {}

  // Lo que dice la propia sesión de Telegram manda: si la cuenta es Premium, se marca Premium
  // (y se guarda para todos los dispositivos si lo guardado no coincidía).
  if (detectedType && detectedType !== getTelegramAccountType()) {
    await setTelegramAccountType(detectedType, sync).catch(() => {});
  }
  const currentType = detectedType || getTelegramAccountType();
  const userName = meInfo ? (meInfo.firstName || meInfo.username || 'Usuario conectado') : '';
  const detectedBadge = detectedType
    ? `<div style="background:${detectedType === 'premium' ? 'rgba(168,85,247,0.15)' : 'rgba(56,189,248,0.12)'};border:1px solid ${detectedType === 'premium' ? 'rgba(168,85,247,0.35)' : 'rgba(56,189,248,0.25)'};color:${detectedType === 'premium' ? '#d8b4fe' : '#7dd3fc'};padding:0.65rem 0.95rem;border-radius:8px;font-size:0.86rem;margin-bottom:1rem;display:flex;align-items:center;gap:0.5rem;">
         <span style="font-size:1.1rem;">${detectedType === 'premium' ? '⭐' : 'ℹ️'}</span>
         <span>Sesión de Telegram${userName ? ` (${esc(userName)})` : ''}: <strong>${detectedType === 'premium' ? 'Cuenta Telegram Premium detectada' : 'Cuenta Normal'}</strong></span>
       </div>`
    : '';

  const { overlay, close } = modal('Ajustes de cuenta', `
    <form class="account-settings-form">
      ${detectedBadge}

      <fieldset class="settings-section">
        <legend class="settings-legend">Cuenta Telegram (Subidas y Límites)</legend>
        <p class="settings-hint">
          El tipo de cuenta define el tamaño máximo por archivo. Esta configuración es de cuenta: se guarda para <strong>todos los dispositivos</strong> y la comparten <strong>todos los perfiles</strong>.
        </p>

        <div class="settings-radios">
          <label class="settings-radio-label ${currentType === 'normal' ? 'is-checked' : ''}" data-focusable tabindex="0" role="radio" aria-checked="${currentType === 'normal'}">
            <input type="radio" name="tgAccountType" value="normal" ${currentType === 'normal' ? 'checked' : ''}>
            <div class="settings-radio-info">
              <strong>⚡ Cuenta Normal (2 GB)</strong>
              <small>Límite estándar de Telegram de 2 GB. Archivos mayores se dividen en partes de ~1.95 GB.</small>
            </div>
          </label>

          <label class="settings-radio-label ${currentType === 'premium' ? 'is-checked' : ''}" data-focusable tabindex="0" role="radio" aria-checked="${currentType === 'premium'}">
            <input type="radio" name="tgAccountType" value="premium" ${currentType === 'premium' ? 'checked' : ''}>
            <div class="settings-radio-info">
              <strong style="color:#d8b4fe;">⭐ Cuenta Telegram Premium (4 GB)</strong>
              <small>Límite ampliado de 4 GB. Permite subir vídeos de hasta 4 GB en 1 solo archivo y fragmentos de ~3.85 GB.</small>
            </div>
          </label>
        </div>
      </fieldset>

      <div class="settings-status" style="margin-top:0.5rem;min-height:1.2rem;font-size:0.86rem;color:#38bdf8;"></div>

      <div class="settings-actions" style="margin-top:1rem;">
        <button class="btn" data-focusable type="submit">Guardar para todos los dispositivos</button>
      </div>
    </form>
  `);

  const form = overlay.querySelector('.account-settings-form');
  const statusEl = overlay.querySelector('.settings-status');

  form.onsubmit = async (e) => {
    e.preventDefault();
    const selected = form.querySelector('input[name="tgAccountType"]:checked')?.value || 'normal';
    statusEl.textContent = 'Guardando configuración...';

    await setTelegramAccountType(selected, sync);
    statusEl.textContent = '✓ Guardado correctamente';

    if (typeof onGlobalChanged === 'function') onGlobalChanged();

    setTimeout(() => {
      close();
    }, 450);
  };
}

/** Bloque «Búfer (este dispositivo)» de Reproducción: solo en la APK (ExoPlayer). */
function bufferFieldset() {
  const b = getDeviceBufferSettings();
  const opt = (value, label, cur) => `<option value="${value}" ${String(cur) === String(value) ? 'selected' : ''}>${label}</option>`;
  const secLabel = { 0: 'Sin espera (como siempre)', 10: '10 segundos', 30: '30 segundos', 60: '1 minuto', 120: '2 minutos', 300: '5 minutos' };
  const mbLabel = { 512: '512 MB', 1024: '1 GB', 2048: '2 GB', 4096: '4 GB', 8192: '8 GB' };
  return `
          <fieldset class="settings-section" data-sec="player">
            <legend class="settings-legend">Búfer (este dispositivo)</legend>
            <div class="settings-field-row">
              <label class="settings-label-inline">
                <span>Tipo de búfer:</span>
                <select name="bufferMode" class="settings-select" data-focusable>
                  ${opt('auto', 'Normal (automático)', b.mode)}
                  ${opt('large', 'Ampliado en memoria', b.mode)}
                  ${opt('disk', 'Archivo temporal (wifi inestable)', b.mode)}
                </select>
              </label>
            </div>
            <div class="settings-field-row" style="margin-top:0.45rem;">
              <label class="settings-label-inline">
                <span>Esperar antes de empezar:</span>
                <select name="bufferStartSec" class="settings-select" data-focusable>
                  ${BUFFER_START_SECONDS.map(v => opt(v, secLabel[v], b.startSec)).join('')}
                </select>
              </label>
            </div>
            <div class="settings-field-row" style="margin-top:0.45rem;">
              <label class="settings-label-inline">
                <span>Tamaño del archivo temporal:</span>
                <select name="bufferDiskMb" class="settings-select" data-focusable>
                  ${BUFFER_DISK_MB.map(v => opt(v, mbLabel[v], b.diskMb)).join('')}
                </select>
              </label>
            </div>
            <div class="settings-field-row" style="margin-top:0.45rem;">
              <label class="settings-label-inline">
                <span>Sonido Dolby/DTS (AC3):</span>
                <select name="dolbyAudio" class="settings-select" data-focusable>
                  ${opt('auto', 'Automático (passthrough)', b.dolbyAudio)}
                  ${opt('decode', 'Decodificar en este equipo', b.dolbyAudio)}
                </select>
              </label>
            </div>
            <p class="settings-hint" style="margin-top:0.35rem;font-size:0.72rem;color:#94a3b8;line-height:1.3;">
              <strong>Sonido Dolby/DTS:</strong> si los vídeos con audio AC3 dan tirones o microsaltos de imagen, prueba <strong>Decodificar en este equipo</strong>
              (sale como estéreo/multicanal PCM). Si con esa opción un vídeo se queda sin sonido, este equipo no puede decodificarlo: vuelve a Automático.
            </p>
            <div class="settings-field-row" style="margin-top:0.45rem;">
              <label class="settings-label-inline">
                <span>Ajustar Hz de la pantalla al vídeo:</span>
                <select name="matchFps" class="settings-select" data-focusable>
                  ${opt('off', 'No', b.matchFps)}
                  ${opt('on', 'Sí (como Kodi/Stremio)', b.matchFps)}
                </select>
              </label>
            </div>
            <p class="settings-hint" style="margin-top:0.35rem;font-size:0.72rem;color:#94a3b8;line-height:1.3;">
              Las películas van a 24 fotogramas por segundo y la tele normalmente a 60 Hz: en los movimientos de cámara se ven microtirones.
              Con <strong>Sí</strong> la tele cambia a 24/50/60 Hz según el vídeo (la pantalla se queda en negro 1-2 s al empezar) y vuelve a su modo al cerrar.
            </p>
            <p class="settings-hint" style="margin-top:0.35rem;font-size:0.72rem;color:#94a3b8;line-height:1.3;">
              Para equipos con mala conexión. <strong>Ampliado</strong> guarda hasta unos minutos en memoria (empieza tras 10 s si no eliges otra espera).
              <strong>Archivo temporal</strong> guarda el vídeo por delante en el almacenamiento del equipo, sigue descargando en pausa y se borra al cerrar el vídeo; usa la espera elegida antes de empezar (puedes pulsar ▶ para empezar antes).
              Si no hay espacio libre suficiente se usa el ampliado.
            </p>
          </fieldset>
          <fieldset class="settings-section" data-sec="player">
            <legend class="settings-legend">Carga del equipo (este dispositivo)</legend>
            <div class="settings-field-row">
              <label class="settings-label-inline">
                <span>Descargas y workers:</span>
                <select name="loadMode" class="settings-select" data-focusable>
                  ${LOAD_MODES.map(m => opt(m, LOAD_MODE_PROFILES[m].label, getLoadMode())).join('')}
                </select>
              </label>
            </div>
            <p class="settings-hint" style="margin-top:0.35rem;font-size:0.72rem;color:#94a3b8;line-height:1.3;">
              Si el vídeo se salta fotogramas aunque haya búfer de sobra, el equipo va justo de CPU: <strong>leve</strong> y <strong>suave</strong>
              hacen menos descargas a la vez y usan menos workers de descifrado, a cambio de bajar más despacio. También limita subidas y descargas a Telegram.
              ${LOAD_MODES.map(m => { const p = LOAD_MODE_PROFILES[m]; return `${p.label}: ${p.concurrency} descargas, ${p.decryptWorkers} ${p.decryptWorkers === 1 ? 'worker' : 'workers'}`; }).join(' · ')}.
              Las descargas cambian en el próximo vídeo; los workers, al volver a abrir la app.
            </p>
          </fieldset>`;
}

export function deviceSettings(profile, sync, onChanged, opts = {}) {
  const devSettings = getDeviceSettings(profile);
  const isAndroidApp = typeof window !== 'undefined' &&
    (window.Capacitor?.isNativePlatform?.() || window.Capacitor?.platform === 'android');
  const currentPlayer = (!isAndroidApp && devSettings.player === 'exoplayer') ? 'artplayer' : devSettings.player;
  const currentSkip = devSettings.skipSeconds;
  const currentScale = devSettings.uiScale;
  const currentPixelZoomIdx = devSettings.pixelZoomIndex;
  const currentPosterSize = devSettings.posterSize ?? 480;
  const currentPosterQuality = devSettings.posterQuality ?? 0.72;

  const exoPlayerOption = isAndroidApp ? `
              <label class="settings-radio-label ${currentPlayer === 'exoplayer' ? 'is-checked' : ''}" data-focusable tabindex="0" role="radio" aria-checked="${currentPlayer === 'exoplayer'}">
                <input type="radio" name="player" value="exoplayer" ${currentPlayer === 'exoplayer' ? 'checked' : ''}>
                <div class="settings-radio-info">
                  <strong>ExoPlayer ★ Recomendado</strong>
                  <small>Nativo Android TV (MKV / 4K / HW)</small>
                </div>
              </label>` : '';

  const { overlay, close } = modal(opts.title || 'Ajustes de dispositivo', `
    <form class="device-settings-form">
      <fieldset class="settings-section" data-sec="player">
            <legend class="settings-legend">Reproductor</legend>
            <div class="settings-radios">
              ${exoPlayerOption}

              <label class="settings-radio-label ${currentPlayer === 'artplayer' ? 'is-checked' : ''}" data-focusable tabindex="0" role="radio" aria-checked="${currentPlayer === 'artplayer'}">
                <input type="radio" name="player" value="artplayer" ${currentPlayer === 'artplayer' ? 'checked' : ''}>
                <div class="settings-radio-info">
                  <strong>ArtPlayer</strong>
                  <small>Reproductor web con OSD cinemático</small>
                </div>
              </label>

              <label class="settings-radio-label ${currentPlayer === 'native' ? 'is-checked' : ''}" data-focusable tabindex="0" role="radio" aria-checked="${currentPlayer === 'native'}">
                <input type="radio" name="player" value="native" ${currentPlayer === 'native' ? 'checked' : ''}>
                <div class="settings-radio-info">
                  <strong>Reproductor nativo</strong>
                  <small>HTML5 estándar (AirPlay / Safari / Web)</small>
                </div>
              </label>
            </div>
          </fieldset>

          ${isAndroidApp ? bufferFieldset() : ''}

          <fieldset class="settings-section" data-sec="playback">
            <legend class="settings-legend">Reproducción e Interfaz</legend>
            <div class="settings-field-row">
              <label class="settings-label-inline">
                <span>Salto por toque / clic:</span>
                <select name="skipSeconds" class="settings-select" data-focusable>
                  <option value="5" ${currentSkip === 5 ? 'selected' : ''}>5 segundos</option>
                  <option value="10" ${currentSkip === 10 ? 'selected' : ''}>10s (por defecto)</option>
                  <option value="15" ${currentSkip === 15 ? 'selected' : ''}>15 segundos</option>
                  <option value="30" ${currentSkip === 30 ? 'selected' : ''}>30 segundos</option>
                </select>
              </label>
            </div>
            <div class="settings-field-row" style="margin-top:0.65rem;">
              <button type="button" class="btn-ghost" data-focusable id="btn-device-skin" style="width:100%;text-align:center;font-weight:600;padding:0.65rem 1rem;">Skin</button>
            </div>
          </fieldset>

          <fieldset class="settings-section" data-sec="posters">
            <legend class="settings-legend">Portadas en Caché (este dispositivo)</legend>
            <div class="settings-field-row">
              <label class="settings-label-inline">
                <span>Tamaño de carátula:</span>
                <select name="posterSize" class="settings-select" data-focusable>
                  <option value="320" ${currentPosterSize === 320 ? 'selected' : ''}>320 px (Compacto / Ligero)</option>
                  <option value="480" ${currentPosterSize === 480 ? 'selected' : ''}>480 px (Predeterminado actual)</option>
                  <option value="600" ${currentPosterSize === 600 ? 'selected' : ''}>600 px (Medio)</option>
                  <option value="720" ${currentPosterSize === 720 ? 'selected' : ''}>720 px (Alto)</option>
                  <option value="800" ${currentPosterSize === 800 ? 'selected' : ''}>800 px (Máxima nitidez)</option>
                  ${![320, 480, 600, 720, 800].includes(currentPosterSize) ? `<option value="${currentPosterSize}" selected>${currentPosterSize} px (Personalizado)</option>` : ''}
                </select>
              </label>
            </div>
            <div class="settings-field-row" style="margin-top:0.45rem;">
              <label class="settings-label-inline">
                <span>Calidad de compresión:</span>
                <select name="posterQuality" class="settings-select" data-focusable>
                  <option value="0.55" ${currentPosterQuality === 0.55 ? 'selected' : ''}>55% (Baja - Ahorro espacio)</option>
                  <option value="0.65" ${currentPosterQuality === 0.65 ? 'selected' : ''}>65% (Media)</option>
                  <option value="0.72" ${currentPosterQuality === 0.72 ? 'selected' : ''}>72% (Predeterminada actual)</option>
                  <option value="0.82" ${currentPosterQuality === 0.82 ? 'selected' : ''}>82% (Alta calidad)</option>
                  <option value="0.92" ${currentPosterQuality === 0.92 ? 'selected' : ''}>92% (Muy alta)</option>
                  ${![0.55, 0.65, 0.72, 0.82, 0.92].includes(currentPosterQuality) ? `<option value="${currentPosterQuality}" selected>${Math.round(currentPosterQuality * 100)}% (Personalizado)</option>` : ''}
                </select>
              </label>
            </div>
            <p class="settings-hint" style="margin-top:0.35rem;font-size:0.72rem;color:#94a3b8;line-height:1.2;">
              Afecta a las nuevas carátulas optimizadas en este equipo.
            </p>
            <div class="settings-field-row" style="margin-top:0.55rem;">
              <button type="button" class="btn-ghost" data-focusable id="btn-refresh-posters" style="width:100%;text-align:center;font-weight:600;padding:0.65rem 1rem;">Refrescar portadas</button>
            </div>
            <p class="settings-hint" style="margin-top:0.3rem;font-size:0.72rem;color:#94a3b8;line-height:1.2;">
              Borra las portadas guardadas en este equipo y las vuelve a convertir con el tamaño y la calidad elegidos.
            </p>
          </fieldset>

      <p class="settings-status" role="status"></p>
      <div class="settings-actions">
        <button class="btn" data-focusable type="submit">Guardar en este dispositivo</button>
      </div>
    </form>
  `, 'Estas preferencias se guardan para este equipo sin alterar otros dispositivos');

  overlay.querySelector('#btn-device-skin').onclick = () => showSkinSettings(profile, sync, onChanged);
  if (filterSections(overlay, opts.only)) overlay.querySelector('#btn-device-skin')?.parentElement?.style.setProperty('display', 'none');

  overlay.querySelector('#btn-refresh-posters')?.addEventListener('click', async () => {
    const btn = overlay.querySelector('#btn-refresh-posters');
    const status = overlay.querySelector('.settings-status');
    const form = overlay.querySelector('form');
    if (!confirm('¿Borrar las portadas guardadas en este equipo y volver a convertirlas?')) return;
    btn.disabled = true;
    if (status) status.textContent = 'Borrando portadas en caché…';
    try {
      // Aplicar ya el tamaño y la calidad seleccionados para que la reconversión los use
      const posterSize = Number(form?.elements.posterSize?.value) || 480;
      const posterQuality = Number(form?.elements.posterQuality?.value) || 0.72;
      setDevicePosterSettings(posterSize, posterQuality);
      await clearPosterCache();
      // Recargar las portadas visibles: se descargan de nuevo y se guardan convertidas
      const imgs = [...document.querySelectorAll('img[data-poster-url]')];
      for (const img of imgs) {
        const url = img.dataset.posterUrl;
        if (!url) continue;
        img.src = url;
        loadPoster(img, url);
      }
      if (status) status.textContent = `✓ Portadas borradas. Se están volviendo a convertir (${posterSize} px · ${Math.round(posterQuality * 100)}%).`;
    } catch (err) {
      if (status) status.textContent = 'Error al refrescar portadas: ' + (err?.message || err);
    } finally {
      btn.disabled = false;
    }
  });

  overlay.querySelectorAll('.settings-radio-label').forEach(label => {
    const radio = label.querySelector('input[type="radio"]');
    const updateRadios = () => {
      if (radio) {
        radio.checked = true;
        overlay.querySelectorAll('.settings-radio-label').forEach(l => {
          const r = l.querySelector('input[type="radio"]');
          const isCh = Boolean(r?.checked);
          l.setAttribute('aria-checked', String(isCh));
          l.classList.toggle('is-checked', isCh);
        });
      }
    };
    label.addEventListener('click', updateRadios);
    label.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        updateRadios();
      }
    });
  });

  overlay.querySelector('form').onsubmit = async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const player = form.elements.player?.value || 'artplayer';
    const skipSeconds = Number(form.elements.skipSeconds?.value) || 10;
    const posterSize = Number(form.elements.posterSize?.value) || 480;
    const posterQuality = Number(form.elements.posterQuality?.value) || 0.72;

    const deviceId = getDeviceId();

    // Guardado exclusivo en este dispositivo (no en perfil ni sincronización global)
    setDevicePosterSettings(posterSize, posterQuality);
    if (form.elements.bufferMode) {
      setDeviceBufferSettings({
        mode: form.elements.bufferMode.value,
        startSec: form.elements.bufferStartSec?.value,
        diskMb: form.elements.bufferDiskMb?.value,
        dolbyAudio: form.elements.dolbyAudio?.value,
        matchFps: form.elements.matchFps?.value,
      });
    }
    if (form.elements.loadMode) setLoadMode(form.elements.loadMode.value);


    // Guardado local inmediato para este dispositivo
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('tgvideo_device_player', player);
      localStorage.setItem('tgvideo_device_skip', String(skipSeconds));
      // Compatibilidad retroactiva con claves por perfil
      localStorage.setItem(`tgvideo_player_${profile.id}`, player);
      localStorage.setItem(`tgvideo_skip_${profile.id}`, String(skipSeconds));
    }

    // Guardado en memoria y en Telegram bajo la clave de este dispositivo.
    // Se conserva todo lo guardado antes desde Skin (escalas, resolución…).
    // Reproductor y salto son solo de este equipo: se guardan bajo devices[deviceId], nunca a nivel de perfil
    saveDeviceEntry(profile, sync, deviceId,
      { player, skip_seconds: skipSeconds },
      {},
      'ajustes de dispositivo');

    close();
    onChanged();
  };
}

// Skin: selector y configuración de cada skin en ./skinSettings.js (se reexporta para no romper importaciones)
export { showSkinSettings };
export { showSkinConfig } from './skinSettings.js';

// 3. Ajustes globales: TMDB y Caché de portadas
export function globalSettings(sync, onChanged, libraryTitles = [], opts = {}) {
  const ownKey = !!getGlobalConfig().tmdb?.apiKey;
  const demoAvailable = !!import.meta.env?.VITE_TMDB_DEMO_API_KEY;
  const status = ownKey ? 'Usando tu clave personalizada de TMDB.' : demoAvailable ? 'Usando clave demo integrada.' : 'No hay clave demo configurada. Introduce tu clave de TMDB.';
  const ownFanartKey = !!getGlobalConfig().fanart?.apiKey;
  const fanartStatus = ownFanartKey ? 'Clave de Fanart.tv configurada y activa.' : 'Opcional. Introduce tu clave de Fanart.tv para logos, carteles y fondos alternativos.';
  const ownTvdbKey = !!getGlobalConfig().tvdb?.apiKey;
  const tvdbPinVal = getGlobalConfig().tvdb?.pin || '';
  const tvdbStatus = ownTvdbKey ? 'Clave de TheTVDB v4 configurada y activa para completar episodios sin traducir.' : 'Opcional. Introduce tu clave de TheTVDB v4 para obtener títulos y sinopsis de episodios cuando no estén en castellano en TMDB.';
  const currentMaxMb = getCacheMaxMb() || 100;

  const { overlay, close } = modal(opts.title || 'Ajustes globales', `
    <form class="global-settings-form">
      <fieldset class="settings-section" data-sec="keys">
        <legend class="settings-legend">Metadatos (TMDB)</legend>
        <p class="settings-hint">${status}</p>
        <label>Clave de TMDB
          <input name="apiKey" type="password" autocomplete="off" data-focusable placeholder="${ownKey ? 'Nueva clave (dejar vacío para conservar)' : 'API Key o token de lectura'}">
        </label>
        ${ownKey ? `<button class="btn-ghost btn-sm" data-focusable type="button" id="reset-tmdb">${demoAvailable ? 'Usar clave demo' : 'Eliminar clave personalizada'}</button>` : ''}
      </fieldset>

      <fieldset class="settings-section" data-sec="keys">
        <legend class="settings-legend">Imágenes de Fanart.tv</legend>
        <p class="settings-hint">${fanartStatus}</p>
        <label>Clave de Fanart.tv
          <input name="fanartApiKey" type="password" autocomplete="off" data-focusable placeholder="${ownFanartKey ? 'Nueva clave (dejar vacío para conservar)' : 'API Key de Fanart.tv'}">
        </label>
        ${ownFanartKey ? `<button class="btn-ghost btn-sm" data-focusable type="button" id="reset-fanart">Eliminar clave de Fanart.tv</button>` : ''}
      </fieldset>

      <fieldset class="settings-section" data-sec="keys">
        <legend class="settings-legend">Metadatos de episodios (TheTVDB)</legend>
        <p class="settings-hint">${tvdbStatus}</p>
        <label>Clave de TheTVDB v4 (API Key)
          <input name="tvdbApiKey" type="password" autocomplete="off" data-focusable placeholder="${ownTvdbKey ? 'Nueva clave (dejar vacío para conservar)' : 'API Key de TheTVDB v4'}">
        </label>
        <label>PIN de suscriptor (opcional)
          <input name="tvdbPin" type="password" autocomplete="off" data-focusable value="${esc(tvdbPinVal)}" placeholder="Solo si tu cuenta requiere PIN de suscriptor">
        </label>
        ${ownTvdbKey ? `<button class="btn-ghost btn-sm" data-focusable type="button" id="reset-tvdb">Eliminar clave de TheTVDB</button>` : ''}
      </fieldset>

      <fieldset class="settings-section" data-sec="cache">
        <legend class="settings-legend">Caché de portadas</legend>
        <p class="settings-hint">Almacena las carátulas en el dispositivo para no descargarlas continuamente.</p>
        <label>Límite de espacio en megas (MB)
          <input name="cacheMaxMb" type="number" min="10" max="2000" step="10" value="${currentMaxMb}" data-focusable>
        </label>
        <div class="cache-stats-box" id="cache-stats">
          <span>Calculando espacio de caché…</span>
        </div>
        <div class="settings-actions-inline">
          <button class="btn-ghost btn-sm" data-focusable type="button" id="btn-optimize-cache">Optimizar caché</button>
          <button class="btn-ghost btn-sm" data-focusable type="button" id="btn-clear-cache">Vaciar caché</button>
        </div>
      </fieldset>

      <p class="settings-status" role="status"></p>
      <div class="settings-actions">
        <button class="btn" data-focusable type="submit">Guardar ajustes</button>
      </div>
    </form>
  `);
  filterSections(overlay, opts.only);

  const statsBox = overlay.querySelector('#cache-stats');
  const refreshStats = async () => {
    if (!statsBox) return;
    const stats = await getPosterCacheStats();
    statsBox.innerHTML = `<strong>Uso actual:</strong> ${stats.mb} MB de ${stats.maxMb} MB · <span>${stats.count} portadas guardadas</span>`;
  };
  refreshStats();

  overlay.querySelector('#btn-optimize-cache')?.addEventListener('click', async () => {
    const btn = overlay.querySelector('#btn-optimize-cache');
    const msg = overlay.querySelector('[role="status"]');
    btn.disabled = true;
    msg.textContent = 'Optimizando caché y eliminando portadas huérfanas…';
    try {
      const validUrls = [];
      const validKeys = [];
      for (const t of libraryTitles) {
        validKeys.push(String(t.id));
        if (t.tmdbId) validKeys.push('tmdb:' + t.tmdbId);
        if (t.metadata?.id) validKeys.push('tmdb:' + t.metadata.id);
        if (t.metadata?.poster) validUrls.push(t.metadata.poster);
        if (t.metadata?.backdrop) validUrls.push(t.metadata.backdrop);
        if (t.archivos) {
          for (const f of t.archivos) {
            if (f.key) validKeys.push(String(f.key));
            if (f.tmdbId) validKeys.push('tmdb:' + f.tmdbId);
            if (f.metadata?.poster) validUrls.push(f.metadata.poster);
          }
        }
      }
      const res = await optimizePosterCache(validUrls);

      let pruneMsg = '';
      const ovBytes = getOverridesSizeBytes();
      if (ovBytes > 1024 * 1024) {
        msg.textContent = 'Overrides > 1 MB: limpiando identificaciones de títulos que ya no están…';
        const pr = await pruneOverrides(validKeys, sync);
        pruneMsg = pr.removed
          ? ` · Overrides: ${pr.removed} entradas eliminadas (${(pr.bytes / 1024).toFixed(0)} KB)`
          : ' · Overrides: sin entradas huérfanas';
      }

      await refreshStats();
      msg.textContent = `✓ Caché optimizada: ${res.deleted} portadas obsoletas eliminadas (${res.freedMb} MB liberados).${pruneMsg}`;
    } catch (e) {
      msg.textContent = 'Error al optimizar: ' + (e?.message || e);
    }
    btn.disabled = false;
  });

  overlay.querySelector('#btn-clear-cache')?.addEventListener('click', async () => {
    if (!confirm('¿Seguro que deseas vaciar toda la caché de portadas?')) return;
    const msg = overlay.querySelector('[role="status"]');
    await clearPosterCache();
    await refreshStats();
    msg.textContent = '✓ Caché de portadas vaciada por completo.';
  });

  async function save({ apiKey, fanartApiKey, tvdbApiKey, tvdbPin, cacheMaxMb }) {
    const buttons = overlay.querySelectorAll('button'); buttons.forEach(b => b.disabled = true);
    const message = overlay.querySelector('[role="status"]');
    message.textContent = 'Guardando configuración…';
    try {
      if (apiKey) {
        const url = new URL('https://api.themoviedb.org/3/configuration');
        const headers = {};
        if (apiKey.includes('.')) headers.Authorization = `Bearer ${apiKey}`;
        else url.searchParams.set('api_key', apiKey);
        const response = await fetch(url, { headers });
        if (!response.ok) throw new Error('No se pudo validar la clave de TMDB. Comprueba la clave y tu conexión.');
      }
      if (fanartApiKey) {
        try {
          await validateFanartKey(fanartApiKey);
        } catch (err) {
          throw new Error('No se pudo validar la clave de Fanart.tv: ' + (err?.message || err));
        }
      }
      if (tvdbApiKey) {
        try {
          await validateTvdbKey(tvdbApiKey, tvdbPin);
        } catch (err) {
          throw new Error('No se pudo validar la clave de TheTVDB: ' + (err?.message || err));
        }
      }
      clearTvdbCache();
      await saveGlobalConfig(sync, { apiKey, fanartApiKey, tvdbApiKey, tvdbPin, cacheMaxMb });
      close(); onChanged();
    } catch (error) { message.textContent = error.message; }
    finally { buttons.forEach(b => b.disabled = false); }
  }

  overlay.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const key = e.currentTarget.elements.apiKey.value.trim();
    const fanartKey = e.currentTarget.elements.fanartApiKey.value.trim();
    const tvdbKey = e.currentTarget.elements.tvdbApiKey?.value?.trim() || '';
    const tvdbPin = e.currentTarget.elements.tvdbPin?.value?.trim() || '';
    const cacheMaxMb = Number(e.currentTarget.elements.cacheMaxMb.value) || 100;
    save({
      apiKey: key || (ownKey ? undefined : ''),
      fanartApiKey: fanartKey || (ownFanartKey ? undefined : ''),
      tvdbApiKey: tvdbKey || (ownTvdbKey ? undefined : ''),
      tvdbPin,
      cacheMaxMb
    });
  };
  overlay.querySelector('#reset-tmdb')?.addEventListener('click', () => {
    const cacheMaxMb = Number(overlay.querySelector('[name="cacheMaxMb"]').value) || 100;
    save({ apiKey: '', cacheMaxMb });
  });
  overlay.querySelector('#reset-fanart')?.addEventListener('click', () => {
    const cacheMaxMb = Number(overlay.querySelector('[name="cacheMaxMb"]').value) || 100;
    save({ fanartApiKey: '', cacheMaxMb });
  });
  overlay.querySelector('#reset-tvdb')?.addEventListener('click', () => {
    const cacheMaxMb = Number(overlay.querySelector('[name="cacheMaxMb"]').value) || 100;
    save({ tvdbApiKey: '', tvdbPin: '', cacheMaxMb });
  });
}