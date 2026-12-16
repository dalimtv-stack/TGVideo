// src/ui/settingsPanel.js
// Panel "Perfil y ajustes" (menú del avatar) común a todas las skins.
// Columna izquierda: perfil y secciones. Columna derecha: opciones de la sección elegida.
// Cada opción abre los formularios de siempre (ui/settings.js) con el estilo del panel
// (clase .tv-sheet), así la lógica de guardado no se duplica.
// El aspecto depende de la skin: androidtv.css (pantalla completa, mando) y
// styles/settingsPanel.css (skin predeterminada: diálogo en PC, pantalla completa en móvil).
import {
  profileAvatar, getDeviceSettings, profileSettings, accountSettings, deviceSettings,
  globalSettings, developerSettings, showSkinSettings,
} from './settings.js';
import { showNewsSettings } from './newsSettings.js';
import { isAndroidApp } from '../core/platform.js';
import { checkForUpdate, CURRENT_VERSION } from '../core/updateCheck.js';
import { startAppUpdate } from '../core/updater.js';
import { getTelegramAccountType } from '../settings/account.js';
import { getGlobalConfig, getCacheMaxMb } from '../settings/global.js';
import { SKIN_OPTIONS, getDeviceSkin } from '../skins/androidtv/tvSkinPrefs.js';
import { cleanupOldDevLogs } from '../utils/devLogger.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const svg = d => `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  profile: svg('<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>'),
  look: svg('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
  play: svg('<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l6-3.5z"/>'),
  storage: svg('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>'),
  account: svg('<path d="M21 4 3 11l6 2 2 6 3-4 5 4z"/>'),
  admin: svg('<path d="M12 3 4 6v6c0 4.5 3.4 8.2 8 9 4.6-.8 8-4.5 8-9V6z"/>'),
  dev: svg('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>'),
  update: svg('<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>'),
};
const PLAYER_LABELS = { exoplayer: 'ExoPlayer', artplayer: 'ArtPlayer', native: 'Nativo' };
const SCOPE_DEVICE = 'Este dispositivo';
const SCOPE_ALL = 'Todos los dispositivos';

/**
 * @param {object} p { profile, sync, onSwitch, onChanged, onGlobalChanged, onOpenAdmin, libraryTitles }
 */
export function showSettingsPanel({ profile, sync, onSwitch, onChanged, onGlobalChanged, onOpenAdmin, libraryTitles = [] }) {
  document.querySelector('.settings-overlay.tvp')?.remove();
  const previousFocus = document.activeElement;
  const isApk = isAndroidApp();
  let updateInfo = null;
  let updateState = 'idle'; // idle | checking | latest | available | error
  let logsCleanText = '';    // estado de «Borrar logs antiguos» (se ve a la derecha de la opción)
  let logsCleaning = false;

  const overlay = document.createElement('div');
  const isTvSkin = document.documentElement.classList.contains('skin-androidtv');
  // Pantalla estrecha (móvil): se ve la lista de secciones o el detalle, no ambos
  const isNarrow = () => !isTvSkin && window.matchMedia?.('(max-width: 760px)').matches;
  const close = () => {
    overlay.remove();
    previousFocus?.focus?.({ preventScroll: true });
  };
  // Tras guardar en un formulario se cierra el panel y se refresca la portada
  const changed = () => { close(); onChanged?.(); };
  const globalChanged = () => { close(); onGlobalChanged?.(); };

  const sections = buildSections();

  function buildSections() {
    const list = [
      {
        id: 'profile', icon: ICONS.profile, label: 'Perfil',
        desc: 'Tu nombre y avatar en el selector de perfiles.',
        rows: () => [
          { label: 'Nombre y avatar', value: profile.name, run: () => profileSettings(profile, sync, changed) },
          { label: 'Cambiar de perfil', hint: 'Volver al selector de perfiles', run: () => { close(); onSwitch?.(); } },
        ],
      },
      {
        id: 'look', icon: ICONS.look, label: 'Apariencia', scope: SCOPE_DEVICE,
        desc: 'Skin de este equipo (con sus propios ajustes) y cómo se ordenan las filas de novedades.',
        rows: () => [
          {
            label: 'Skin',
            hint: 'Elegir skin y configurarla',
            value: SKIN_OPTIONS.find(o => o.id === getDeviceSkin())?.label || '',
            run: () => showSkinSettings(profile, sync, changed),
          },
          { label: 'Novedades', hint: 'Orden de las filas de películas y series', run: () => showNewsSettings(profile, sync, changed) },
        ],
      },
      {
        id: 'play', icon: ICONS.play, label: 'Reproducción', scope: SCOPE_DEVICE,
        desc: 'Reproductor que se usa en este equipo y salto al pulsar adelante o atrás.',
        rows: () => {
          const dev = getDeviceSettings(profile);
          return [{
            label: 'Reproductor y salto',
            value: `${PLAYER_LABELS[dev.player] || dev.player} · ${dev.skipSeconds} s`,
            run: () => deviceSettings(profile, sync, changed, { only: ['player', 'playback'], title: 'Reproducción' }),
          }];
        },
      },
      {
        id: 'storage', icon: ICONS.storage, label: 'Almacenamiento', scope: SCOPE_DEVICE,
        desc: 'Calidad de las portadas guardadas y espacio que ocupan.',
        rows: () => {
          const dev = getDeviceSettings(profile);
          return [
            {
              label: 'Calidad de portadas',
              value: `${dev.posterSize ?? 480} px · ${Math.round((dev.posterQuality ?? 0.72) * 100)} %`,
              run: () => deviceSettings(profile, sync, changed, { only: ['posters'], title: 'Calidad de portadas' }),
            },
            {
              label: 'Espacio de caché', hint: 'Límite común a todos los dispositivos',
              value: `${getCacheMaxMb() || 100} MB`,
              run: () => globalSettings(sync, globalChanged, libraryTitles, { only: ['cache'], title: 'Espacio de caché' }),
            },
          ];
        },
      },
      {
        id: 'account', icon: ICONS.account, label: 'Cuenta y servicios', scope: SCOPE_ALL,
        desc: 'Tipo de cuenta de Telegram y claves de los servicios de metadatos.',
        rows: () => {
          const cfg = getGlobalConfig();
          const demo = !!import.meta.env?.VITE_TMDB_DEMO_API_KEY;
          const mark = ok => (ok ? '✓' : '–');
          return [
            {
              label: 'Cuenta de Telegram',
              value: getTelegramAccountType() === 'premium' ? 'Premium · 4 GB' : 'Normal · 2 GB',
              run: () => accountSettings(sync, globalChanged),
            },
            {
              label: 'Claves de metadatos',
              value: `TMDB ${cfg.tmdb?.apiKey ? '✓' : demo ? 'demo' : '–'} · Fanart ${mark(cfg.fanart?.apiKey)} · TVDB ${mark(cfg.tvdb?.apiKey)}`,
              run: () => globalSettings(sync, globalChanged, libraryTitles, { only: ['keys'], title: 'Claves de metadatos' }),
            },
          ];
        },
      },
      {
        id: 'admin', icon: ICONS.admin, label: 'Administrador',
        desc: 'Filtros de edad, canales externos, vídeos reenviados, subidas y listados.',
        rows: () => [{ label: 'Abrir administración', run: () => { close(); onOpenAdmin?.(); } }],
      },
      {
        id: 'dev', icon: ICONS.dev, label: 'Desarrollador',
        desc: 'Log de depuración, panel de velocidad, prueba de velocidad del reproductor y estado de Telegram.',
        rows: () => [
          { label: 'Diagnóstico y logs', run: () => developerSettings(profile, sync) },
          {
            label: 'Borrar logs antiguos',
            hint: 'Deja los 5 más recientes en Perfiles::TGVideo::tgstorage',
            value: logsCleanText,
            run: () => runLogsCleanup(),
          },
          {
            label: 'Estado Telegram',
            hint: 'Bloqueos por flood, reducción de velocidad, conexiones y transferencias',
            run: () => import('./tgStatusView.js').then(m => m.showTelegramStatus()),
          },
        ],
      },
    ];
    if (isApk) {
      list.push({
        id: 'update', icon: ICONS.update, label: 'Actualización',
        desc: `Versión instalada ${CURRENT_VERSION}. Las versiones nuevas se descargan desde GitHub.`,
        rows: () => [updateRow()],
      });
    }
    return list;
  }

  async function runLogsCleanup() {
    if (logsCleaning) return;
    logsCleaning = true;
    const say = (text) => {
      logsCleanText = text;
      if (document.body.contains(overlay) && activeId === 'dev') refreshDetail(true);
    };
    say('Buscando…');
    try {
      const { found, deleted } = await cleanupOldDevLogs({
        getClient: typeof window !== 'undefined' && window.tg?.getClient,
        peerOf: typeof window !== 'undefined' && window.tg?.peerOf,
        sync,
        keep: 5,
        onProgress: ({ found: f, deleted: d }) => say(d ? `Borrando ${d} de ${Math.max(0, f - 5)}…` : `Buscando… ${f}`),
      });
      say(deleted ? `✓ ${deleted} borrados` : `✓ Nada que borrar (${found})`);
    } catch (err) {
      console.warn('[devLogger] Error al borrar logs:', err?.message || err);
      say('Error, reintenta');
    } finally {
      logsCleaning = false;
    }
  }

  function updateRow() {
    if (updateState === 'available' && updateInfo) {
      return { label: 'Descargar y actualizar', value: updateInfo.latestVersion, accent: true, run: () => { close(); startAppUpdate(updateInfo); } };
    }
    const value = { idle: `Versión ${CURRENT_VERSION}`, checking: 'Buscando…', latest: 'Al día ✓', error: 'Error, reintenta' }[updateState];
    return { label: 'Buscar actualización', value, run: () => runUpdateCheck(true) };
  }

  async function runUpdateCheck(force) {
    if (updateState === 'checking') return;
    updateState = 'checking';
    if (force) refreshDetail(true);
    try {
      updateInfo = await checkForUpdate(force);
      updateState = updateInfo?.hasUpdate ? 'available' : (force ? 'latest' : 'idle');
      if (updateInfo?.hasUpdate) {
        const dot = document.getElementById('profile-update-dot');
        if (dot) dot.style.display = 'block';
        overlay.querySelector('.tvp-sec[data-sec="update"]')?.classList.add('has-dot');
      }
    } catch (_) {
      updateState = force ? 'error' : 'idle';
    }
    if (document.body.contains(overlay)) refreshDetail(force);
  }

  overlay.className = `settings-overlay tvp ${isTvSkin ? 'tvp--tv' : 'tvp--default'}`;
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Perfil y ajustes');
  overlay.innerHTML = `
    <div class="tvp-shell">
    <button type="button" class="tvp-close" aria-label="Cerrar" tabindex="-1">×</button>
    <aside class="tvp-side">
      <div class="tvp-who">
        <span class="avatar tvp-avatar">${profileAvatar(profile)}</span>
        <div class="tvp-who-text"><strong>${esc(profile.name)}</strong><small>Perfil y ajustes</small></div>
      </div>
      <nav class="tvp-sections" aria-label="Secciones">
        ${sections.map(s => `
          <button type="button" class="tvp-sec" data-focusable data-sec="${s.id}">
            <span class="tvp-sec-icon">${s.icon}</span>
            <span class="tvp-sec-label">${esc(s.label)}</span>
            <span class="tvp-sec-chev" aria-hidden="true">›</span>
          </button>`).join('')}
      </nav>
      <div class="tvp-version">TGVideo ${esc(CURRENT_VERSION)}</div>
    </aside>
    <section class="tvp-detail" aria-live="polite"></section>
    </div>`;
  document.body.append(overlay);

  const detail = overlay.querySelector('.tvp-detail');
  const secButtons = () => [...overlay.querySelectorAll('.tvp-sec')];
  const rowButtons = () => [...detail.querySelectorAll('.tvp-row')];
  let activeId = sections[0].id;
  let currentRows = [];

  function renderDetail(id) {
    const sec = sections.find(s => s.id === id) || sections[0];
    activeId = sec.id;
    secButtons().forEach(b => b.classList.toggle('is-active', b.dataset.sec === sec.id));
    currentRows = sec.rows();
    detail.innerHTML = `
      <header class="tvp-detail-head">
        <button type="button" class="tvp-back" aria-label="Volver a las secciones">‹</button>
        <span class="tvp-detail-icon">${sec.icon}</span>
        <h2>${esc(sec.label)}</h2>
        ${sec.scope ? `<span class="tvp-scope">${esc(sec.scope)}</span>` : ''}
      </header>
      <p class="tvp-desc">${esc(sec.desc)}</p>
      <div class="tvp-rows">
        ${currentRows.map((r, i) => `
          <button type="button" class="tvp-row ${r.accent ? 'is-accent' : ''}" data-focusable data-row="${i}">
            <span class="tvp-row-main">
              <strong>${esc(r.label)}</strong>
              ${r.hint ? `<small>${esc(r.hint)}</small>` : ''}
            </span>
            ${r.value ? `<span class="tvp-row-value">${esc(r.value)}</span>` : ''}
            <span class="tvp-chev" aria-hidden="true">›</span>
          </button>`).join('')}
      </div>`;
    rowButtons().forEach(btn => {
      btn.onclick = () => currentRows[Number(btn.dataset.row)]?.run?.();
    });
    const back = detail.querySelector('.tvp-back');
    if (back) back.onclick = () => showSectionList();
  }

  // Móvil: volver de una sección a la lista de secciones
  function showSectionList() {
    overlay.classList.remove('is-detail');
    focusSection(activeId);
  }

  // Repinta la columna derecha conservando el foco si estaba en una opción
  function refreshDetail(keepRowFocus) {
    const idx = rowButtons().indexOf(document.activeElement);
    renderDetail(activeId);
    if (keepRowFocus && idx >= 0) rowButtons()[Math.min(idx, rowButtons().length - 1)]?.focus({ preventScroll: true });
  }

  const focusSection = id => overlay.querySelector(`.tvp-sec[data-sec="${id}"]`)?.focus({ preventScroll: true });
  const enterRows = () => rowButtons()[0]?.focus({ preventScroll: true });

  // Atrás: desde las opciones vuelve a la sección; desde la sección cierra el panel.
  // El botón oculto "Cerrar" lo usa también el manejador global del mando (ui/dpad.js) y la tecla Atrás de la APK.
  const goBack = () => {
    if (overlay.classList.contains('is-detail') && isNarrow()) showSectionList();
    else if (document.activeElement?.closest('.tvp-detail')) focusSection(activeId);
    else close();
  };
  // En la skin TV el botón oculto "Cerrar" lo usa el mando (Atrás); con ratón o táctil cierra directamente
  overlay.querySelector('.tvp-close').onclick = e => { if (e.detail > 0 && !isTvSkin) close(); else goBack(); };

  secButtons().forEach(btn => {
    btn.addEventListener('focus', () => {
      if (isNarrow()) return; // en móvil el detalle solo se abre al pulsar
      if (btn.dataset.sec !== activeId || !detail.childElementCount) renderDetail(btn.dataset.sec);
    });
    btn.onclick = () => {
      renderDetail(btn.dataset.sec);
      if (isNarrow()) overlay.classList.add('is-detail');
      enterRows();
    };
  });

  overlay.addEventListener('keydown', e => {
    const isBack = ['Escape', 'GoBack', 'Back'].includes(e.key) || e.keyCode === 4 || e.key === 'Backspace';
    if (isBack) { e.preventDefault(); e.stopPropagation(); goBack(); return; }
    const dir = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
    if (dir === undefined) return;
    const cur = document.activeElement;
    if (!cur || !overlay.contains(cur) || !cur.closest('.tvp-sec, .tvp-row')) {
      // Foco fuera de las listas (p. ej. botón cerrar/volver): se lleva a la lista
      e.preventDefault();
      e.stopPropagation();
      (overlay.classList.contains('is-detail') ? rowButtons()[0] : secButtons()[0])?.focus({ preventScroll: true });
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const inRows = !!cur?.closest('.tvp-detail');
    const list = inRows ? rowButtons() : secButtons();
    if (dir === 'right') {
      if (!inRows) { if (isNarrow()) cur?.click?.(); else enterRows(); }
      return;
    }
    if (dir === 'left') { if (inRows) goBack(); return; }
    const idx = list.indexOf(cur);
    const next = list[idx < 0 ? 0 : Math.max(0, Math.min(list.length - 1, idx + dir))];
    next?.focus({ preventScroll: true });
    next?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

  renderDetail(activeId);
  focusSection(activeId);
  // En la skin predeterminada con ratón/táctil no se marca el foco inicial
  if (!isTvSkin && !document.documentElement.classList.contains('is-tv')) secButtons()[0]?.blur();
  if (isApk) runUpdateCheck(false);
  return { overlay, close };
}
