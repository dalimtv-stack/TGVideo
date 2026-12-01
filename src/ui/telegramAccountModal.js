// src/ui/telegramAccountModal.js
// Modal interactivo para preguntar y configurar el tipo de cuenta de Telegram (Normal vs Premium)
// para subida de vídeos de gran tamaño (fragmentación multipart transparente).

import { modal } from './settings.js';
import {
  getTelegramAccountType,
  setTelegramAccountType,
  hasConfiguredTelegramAccountType,
  detectTelegramAccountType,
  TELEGRAM_MAX_NORMAL_BYTES,
  TELEGRAM_MAX_PREMIUM_BYTES,
} from '../settings/account.js';

function esc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

/**
 * Muestra el diálogo modal al usuario preguntándole si tiene cuenta Normal o Premium en Telegram.
 * @param {Object} options
 * @param {any} [options.client] Cliente de Telegram conectado
 * @param {string} [options.fileName] Nombre del archivo detectado
 * @param {number} [options.fileSize] Tamaño en bytes del archivo detectado
 * @param {any} [options.sync] Instancia de sincronización de perfiles/cuenta
 * @returns {Promise<'normal'|'premium'>}
 */
export async function promptTelegramAccountType({ client, fileName = '', fileSize = 0, sync = null } = {}) {
  let detected = null;
  if (client) {
    try {
      detected = await detectTelegramAccountType(client);
    } catch (_) {}
  }

  const currentSaved = getTelegramAccountType();
  const initialPick = currentSaved || detected || 'normal';

  return new Promise((resolve) => {
    let resolved = false;

    const sizeStr = fileSize > 0 ? formatBytes(fileSize) : '';
    const fileNotice = fileName
      ? `<div style="background:rgba(56,189,248,0.1);border:1px solid rgba(56,189,248,0.25);border-radius:8px;padding:0.75rem 1rem;margin-bottom:1rem;">
           <div style="color:#38bdf8;font-weight:600;font-size:0.95rem;word-break:break-all;">${esc(fileName)}</div>
           ${sizeStr ? `<div style="color:#94a3b8;font-size:0.85rem;margin-top:0.2rem;">Tamaño detectado: <strong>${sizeStr}</strong></div>` : ''}
         </div>`
      : '';

    const detectedBadge = detected
      ? `<div style="background:${detected === 'premium' ? 'rgba(168,85,247,0.15)' : 'rgba(56,189,248,0.12)'};border:1px solid ${detected === 'premium' ? 'rgba(168,85,247,0.3)' : 'rgba(56,189,248,0.25)'};color:${detected === 'premium' ? '#d8b4fe' : '#7dd3fc'};padding:0.6rem 0.9rem;border-radius:6px;font-size:0.85rem;margin-bottom:1rem;display:flex;align-items:center;gap:0.5rem;">
           <span>✨</span>
           <span>Sesión de Telegram detectada: <strong>${detected === 'premium' ? 'Cuenta Telegram Premium ⭐' : 'Cuenta Telegram Normal'}</strong></span>
         </div>`
      : '';

    const bodyHtml = `
      <div style="color:#e2e8f0;display:flex;flex-direction:column;gap:0.9rem;">
        ${fileNotice}
        ${detectedBadge}

        <p style="margin:0;font-size:0.92rem;line-height:1.45;color:#cbd5e1;">
          Telegram impone límites al tamaño máximo por archivo según tu cuenta. TGVideo se sincroniza para que todos tus dispositivos y perfiles utilicen el límite adecuado:
        </p>

        <div style="display:flex;flex-direction:column;gap:0.75rem;margin-top:0.25rem;">
          <button type="button" id="btn-pick-premium" class="btn-secondary" data-focusable style="padding:0.9rem 1.1rem;text-align:left;display:flex;justify-content:space-between;align-items:center;border:${initialPick === 'premium' ? '2px solid #a855f7' : '1px solid #444'};background:${initialPick === 'premium' ? 'rgba(168,85,247,0.1)' : 'rgba(255,255,255,0.03)'};border-radius:8px;cursor:pointer;">
            <div>
              <div style="font-weight:700;font-size:1rem;color:#f3e8ff;display:flex;align-items:center;gap:0.4rem;">
                <span>⭐ Telegram Premium</span>
                <span style="font-size:0.75rem;background:#9333ea;color:#fff;padding:0.1rem 0.45rem;border-radius:999px;">Hasta 4 GB</span>
              </div>
              <div style="font-size:0.82rem;color:#94a3b8;margin-top:0.25rem;">
                Permite archivos y partes de hasta ~3.85 GB (subida directa sin fragmentar hasta 4 GB).
              </div>
            </div>
            <span style="color:#a855f7;font-size:1.4rem;">›</span>
          </button>

          <button type="button" id="btn-pick-normal" class="btn-secondary" data-focusable style="padding:0.9rem 1.1rem;text-align:left;display:flex;justify-content:space-between;align-items:center;border:${initialPick === 'normal' ? '2px solid #38bdf8' : '1px solid #444'};background:${initialPick === 'normal' ? 'rgba(56,189,248,0.08)' : 'rgba(255,255,255,0.03)'};border-radius:8px;cursor:pointer;">
            <div>
              <div style="font-weight:700;font-size:1rem;color:#e0f2fe;display:flex;align-items:center;gap:0.4rem;">
                <span>⚡ Cuenta Normal (Gratuita)</span>
                <span style="font-size:0.75rem;background:#0284c7;color:#fff;padding:0.1rem 0.45rem;border-radius:999px;">Hasta 2 GB</span>
              </div>
              <div style="font-size:0.82rem;color:#94a3b8;margin-top:0.25rem;">
                Subida segura dividida en partes de ~1.95 GB compatibles con cualquier cuenta estándar.
              </div>
            </div>
            <span style="color:#38bdf8;font-size:1.4rem;">›</span>
          </button>
        </div>

        <label style="display:flex;align-items:center;gap:0.6rem;font-size:0.85rem;color:#94a3b8;margin-top:0.3rem;cursor:pointer;">
          <input type="checkbox" id="chk-remember-account" checked style="accent-color:#38bdf8;width:17px;height:17px;" />
          Guardar en Ajustes de cuenta para todos los dispositivos y perfiles
        </label>
      </div>
    `;

    const { overlay, close } = modal(
      '¿Qué tipo de cuenta de Telegram tienes?',
      bodyHtml,
      'Configuración de cuenta y límites de subida'
    );

    const finish = async (choice) => {
      if (resolved) return;
      resolved = true;
      const chk = overlay.querySelector('#chk-remember-account');
      const remember = chk ? chk.checked : true;
      if (remember) {
        await setTelegramAccountType(choice, sync || (typeof window !== 'undefined' ? window.sync : null));
      }
      close();
      resolve(choice);
    };

    overlay.querySelector('#btn-pick-premium')?.addEventListener('click', () => finish('premium'));
    overlay.querySelector('#btn-pick-normal')?.addEventListener('click', () => finish('normal'));

    const closeBtn = overlay.querySelector('[aria-label="Cerrar"]');
    if (closeBtn) {
      const origClose = closeBtn.onclick;
      closeBtn.onclick = () => {
        if (!resolved) {
          resolved = true;
          resolve(getTelegramAccountType());
        }
        if (typeof origClose === 'function') origClose();
      };
    }
  });
}

/**
 * Renderiza el selector de cuenta (Normal / Premium) directamente en el formulario de subida,
 * mostrando cuántas partes se crearán y permitiendo cambiarlo con 1 click.
 */
export function renderAccountSelectorInline({ container, file = null, sync = null, onChange = null }) {
  if (!container) return;

  const currentType = getTelegramAccountType();
  const maxBytes = currentType === 'premium' ? TELEGRAM_MAX_PREMIUM_BYTES : TELEGRAM_MAX_NORMAL_BYTES;
  const isMultipart = file && file.size > maxBytes;
  const partCount = isMultipart ? Math.ceil(file.size / maxBytes) : 1;
  const partSizeFormatted = currentType === 'premium' ? '~3.85 GB' : '~1.95 GB';

  let statusText = '';
  if (file && file.size > 0) {
    if (file.size <= TELEGRAM_MAX_NORMAL_BYTES) {
      statusText = `<span style="color:#4ade80;">✅ Subida directa sin fragmentar (límite 2 GB)</span>`;
    } else if (file.size <= TELEGRAM_MAX_PREMIUM_BYTES) {
      if (currentType === 'premium') {
        statusText = `<span style="color:#a855f7;font-weight:600;">⭐ Subida directa en 1 archivo (válido con Telegram Premium)</span>`;
      } else {
        statusText = `<span style="color:#38bdf8;font-weight:600;">⚡ Se dividirá en 2 partes (${partSizeFormatted} c/u) con cuenta Normal. <button type="button" id="btn-quick-switch-premium" style="background:none;border:none;color:#d8b4fe;text-decoration:underline;cursor:pointer;font-size:0.82rem;font-weight:700;">¿Tienes Premium? Cambiar</button></span>`;
      }
    } else {
      statusText = `<span style="color:#38bdf8;font-weight:600;">⚡ Se dividirá en ${partCount} partes (${partSizeFormatted} c/u)</span>`;
    }
  }

  container.innerHTML = `
    <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:6px;padding:0.6rem 0.9rem;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0.5rem;font-size:0.85rem;">
      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
        <span style="color:#94a3b8;">Cuenta de Telegram (todos los perfiles):</span>
        <button type="button" id="btn-toggle-account-type" class="btn-secondary admin-btn-sm" data-focusable style="background:${currentType === 'premium' ? 'rgba(168,85,247,0.2)' : 'rgba(56,189,248,0.2)'};border-color:${currentType === 'premium' ? '#a855f7' : '#38bdf8'};color:${currentType === 'premium' ? '#d8b4fe' : '#38bdf8'};font-weight:600;padding:0.25rem 0.65rem;">
          ${currentType === 'premium' ? '⭐ Telegram Premium (4 GB)' : '⚡ Normal (2 GB)'} · Cambiar
        </button>
      </div>
      <div style="font-size:0.82rem;">${statusText}</div>
    </div>
  `;

  const doToggle = async (forcedType = null) => {
    const newType = forcedType || (currentType === 'premium' ? 'normal' : 'premium');
    await setTelegramAccountType(newType, sync || (typeof window !== 'undefined' ? window.sync : null));
    renderAccountSelectorInline({ container, file, sync, onChange });
    if (typeof onChange === 'function') onChange(newType);
  };

  container.querySelector('#btn-toggle-account-type')?.addEventListener('click', () => doToggle());
  container.querySelector('#btn-quick-switch-premium')?.addEventListener('click', () => doToggle('premium'));
}