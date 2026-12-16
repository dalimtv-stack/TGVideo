// src/ui/downloadSource.js
// «URL de descarga» de las tareas de la barra inferior.
// Cada descarga sale de un mensaje de Telegram; su URL es el enlace a ese mensaje
// (https://t.me/c/<canal>/<mensaje> o https://t.me/<usuario>/<mensaje>).
// - buildTelegramMessageLink(): enlace de un archivo de la biblioteca o de un reenvío.
// - parseTelegramMessageLink(): entiende t.me/c/…, t.me/usuario/…, tg://privatepost, tg://resolve
//   o solo el número de mensaje (mismo canal).
// - fetchTelegramMessageForLink(): comprueba que el nuevo enlace apunta a un vídeo/archivo y
//   devuelve el mensaje con su nombre, tamaño y tipo.
// - showTaskSourceModal(): ventana para ver, copiar, abrir y (si la tarea aún espera) editar la URL.
//   Con keyEditor (subidas de Jellyfin) añade «Clave API de Jellyfin», que se puede cambiar aunque la
//   tarea ya haya empezado, esté desforzada o interrumpida.
// Sin estilos fijos de skin: usa las clases admin-modal-* y btn-* del tema.

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** ID numérico del canal sin el prefijo -100 (como lo usa t.me/c/). */
export function cleanChannelId(value) {
  return String(value ?? '').split('_top_')[0].trim().replace(/^-100/, '').replace(/^-/, '');
}

// sourceUsername / sourceChannelId: origen cambiado a mano en un reenvío (el destino no cambia)
function channelUsernameOf(file) {
  if (file?.sourceChannelId || file?.sourceUsername) return String(file.sourceUsername || '').replace(/^@/, '');
  const ch = file?.channel;
  const u = (ch && typeof ch === 'object') ? (ch.username || ch.usernames?.[0]?.username || '') : '';
  return String(u || file?.channelUsername || '').replace(/^@/, '').trim();
}

function channelRawIdOf(file) {
  if (file?.sourceChannelId) return String(file.sourceChannelId);
  const ch = file?.channel;
  if (ch && typeof ch === 'object') {
    return String(ch.tgChannelId || file.channelId || ch.id || '');
  }
  return String(file?.channelId || ch || '');
}

/** Enlace t.me del mensaje del que sale un archivo. Cadena vacía si no se puede saber. */
export function buildTelegramMessageLink(file) {
  const messageId = Number(file?.messageId || file?.msg?.id || 0);
  if (!messageId) return '';
  const username = channelUsernameOf(file);
  if (username) return `https://t.me/${username}/${messageId}`;
  const raw = channelRawIdOf(file);
  const id = cleanChannelId(raw);
  if (!/^\d+$/.test(id)) return '';
  const topic = String(raw).includes('_top_') ? String(raw).split('_top_')[1] : '';
  return topic && /^\d+$/.test(topic)
    ? `https://t.me/c/${id}/${topic}/${messageId}`
    : `https://t.me/c/${id}/${messageId}`;
}

/**
 * Lee un enlace de mensaje de Telegram.
 * @returns {{ channelId?: string, username?: string, messageId: number } | null}
 *          channelId sin -100; sin channelId ni username = mismo canal que antes.
 */
export function parseTelegramMessageLink(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return { messageId: Number(s) };

  let m = s.match(/^tg:\/\/privatepost\?(.+)$/i);
  if (m) {
    const p = new URLSearchParams(m[1]);
    const ch = cleanChannelId(p.get('channel'));
    const post = Number(p.get('post'));
    return /^\d+$/.test(ch) && post > 0 ? { channelId: ch, messageId: post } : null;
  }
  m = s.match(/^tg:\/\/resolve\?(.+)$/i);
  if (m) {
    const p = new URLSearchParams(m[1]);
    const domain = String(p.get('domain') || '').trim();
    const post = Number(p.get('post'));
    return domain && post > 0 ? { username: domain, messageId: post } : null;
  }

  const url = s.replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me|telegram\.dog)\//i, '');
  if (url === s && !/^c\//i.test(s)) return null;
  const parts = url.split(/[?#]/)[0].split('/').filter(Boolean);
  if (parts[0]?.toLowerCase() === 'c') {
    const ch = cleanChannelId(parts[1]);
    const post = Number(parts[parts.length - 1]);
    return /^\d+$/.test(ch) && parts.length >= 3 && post > 0 ? { channelId: ch, messageId: post } : null;
  }
  if (parts[0] === 's') parts.shift(); // vista previa web: t.me/s/usuario/123
  const username = String(parts[0] || '').replace(/^@/, '');
  const post = Number(parts[parts.length - 1]);
  if (!/^[A-Za-z][A-Za-z0-9_]{3,}$/.test(username) || parts.length < 2 || !(post > 0)) return null;
  return { username, messageId: post };
}

/** ¿El enlace leído es del mismo canal que el archivo? */
export function isSameChannel(parsed, file) {
  if (!parsed) return false;
  if (!parsed.channelId && !parsed.username) return true;
  if (parsed.username) {
    return parsed.username.toLowerCase() === channelUsernameOf(file).toLowerCase();
  }
  return parsed.channelId === cleanChannelId(channelRawIdOf(file));
}

function filenameOf(msg) {
  const doc = msg?.document || msg?.media?.document;
  return doc?.attributes?.find(a => a.className === 'DocumentAttributeFilename')?.fileName || `video_${msg?.id}.mp4`;
}

/**
 * Busca en Telegram el mensaje del enlace y comprueba que tiene archivo.
 * @param {object} client                         Cliente GramJS
 * @param {object} file                           Archivo actual (para «mismo canal»)
 * @param {string} text                           Enlace escrito por el usuario
 * @param {(target:any)=>Promise<any>} resolvePeer Resuelve el canal (peer actual o «-100…»/usuario)
 */
export async function fetchTelegramMessageForLink(client, file, text, resolvePeer) {
  if (!client) throw new Error('Cliente de Telegram no disponible');
  const parsed = parseTelegramMessageLink(text);
  if (!parsed) throw new Error('No es un enlace de mensaje de Telegram válido (ej.: https://t.me/c/123456/789)');
  const same = isSameChannel(parsed, file);
  const target = same
    ? (file.sourcePeer || file.peer || file.channel || file.channelId)
    : (parsed.username || `-100${parsed.channelId}`);
  let peer;
  try {
    peer = await resolvePeer(target);
  } catch (err) {
    throw new Error(`No se pudo abrir el canal del enlace: ${err?.message || err}`);
  }
  const [msg] = await client.getMessages(peer, { ids: [parsed.messageId] });
  if (!msg) throw new Error(`No existe el mensaje ${parsed.messageId} en ese canal`);
  const doc = msg.document || msg.media?.document;
  if (!msg.media || !doc) throw new Error(`El mensaje ${parsed.messageId} no tiene ningún archivo`);
  return {
    same,
    parsed,
    peer,
    msg,
    channelTarget: same ? null : target,
    channelId: same ? null : (parsed.username ? null : `-100${parsed.channelId}`),
    messageId: msg.id,
    fileName: filenameOf(msg),
    size: Number(doc.size?.toString?.() || doc.size || 0),
    mimeType: doc.mimeType || 'video/mp4',
  };
}

let openModal = null;

/**
 * Ventana de la URL de descarga.
 * @param {object} opts
 * @param {string} opts.title           Nombre de la tarea
 * @param {string} opts.url             URL actual
 * @param {boolean} opts.editable       true si se puede cambiar (tarea aún en espera)
 * @param {string} [opts.lockedReason]  Por qué no se puede cambiar
 * @param {(text:string)=>Promise<{url?:string}|void>} [opts.onSave]
 * @param {Element} [opts.returnFocus]  Elemento al que vuelve el foco al cerrar
 * @param {object} [opts.texts]         Textos para otros orígenes (subidas de URL / Jellyfin):
 *                                      { heading, label, placeholder, help, openLabel }
 * @param {object} [opts.keyEditor]     Clave API de Jellyfin: { onSave(key):Promise, help?, lockedReason? }.
 *                                      Sin onSave solo se explica por qué no se puede cambiar.
 */
export function showTaskSourceModal({ title = '', url = '', editable = false, lockedReason = '', onSave = null, returnFocus = null, texts = null, keyEditor = null } = {}) {
  const tx = {
    heading: '🔗 URL de descarga',
    label: 'Enlace del mensaje de Telegram',
    placeholder: 'https://t.me/c/123456/789',
    help: 'Pega el enlace de otro mensaje (https://t.me/c/…, https://t.me/usuario/…) o solo el número de mensaje para el mismo canal. Se comprueba en Telegram antes de guardarlo.',
    openLabel: 'Abrir en Telegram',
    ...(texts || {}),
  };
  openModal?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'admin-modal-overlay task-source-overlay';
  overlay.style.zIndex = '1000010';
  const canEdit = Boolean(editable && typeof onSave === 'function');
  const canEditKey = Boolean(keyEditor && typeof keyEditor.onSave === 'function');
  const keyBlock = keyEditor ? `
      <div class="task-source-key" style="margin-top:1rem; padding-top:.75rem; border-top:1px solid rgba(255,255,255,0.12);">
        <label class="admin-field-group" style="display:flex; flex-direction:column; gap:.35rem;">
          <span>🔑 Clave API de Jellyfin</span>
          <input type="password" class="admin-input" id="task-source-key" data-focusable value=""
            ${canEditKey ? '' : 'disabled'} spellcheck="false" autocomplete="off" autocapitalize="off"
            placeholder="Clave nueva (Jellyfin › Panel de control › Claves API)" style="width:100%; font-family:monospace;">
        </label>
        <p style="margin:.5rem 0 0; font-size:.8rem; opacity:.75;">${esc(canEditKey
          ? (keyEditor.help || 'Se comprueba con Jellyfin y se aplica al momento, aunque la subida ya haya empezado: sigue por el mismo bloque.')
          : (keyEditor.lockedReason || 'La clave ya no se puede cambiar en esta tarea.'))}</p>
        <p id="task-source-key-msg" role="alert" style="margin:.4rem 0 0; color:#f87171; min-height:1.1em;"></p>
        ${canEditKey ? `<div style="display:flex; justify-content:flex-end; gap:.6rem; flex-wrap:wrap;">
          <button type="button" class="btn-secondary" data-focusable id="task-source-key-show">👁 Mostrar</button>
          <button type="button" class="btn-primary" data-focusable id="task-source-key-save">🔑 Cambiar clave</button>
        </div>` : ''}
      </div>` : '';
  overlay.innerHTML = `
    <div class="admin-modal-card task-source-card" role="dialog" aria-modal="true" aria-label="${esc(tx.heading.replace(/^🔗\s*/, ''))}" style="max-width: 640px; width: 100%;">
      <h3 style="margin-top:0;">${esc(tx.heading)}</h3>
      <p style="margin:0 0 .75rem; opacity:.8; word-break:break-word;">${esc(title)}</p>
      <label class="admin-field-group" style="display:flex; flex-direction:column; gap:.35rem;">
        <span>${esc(tx.label)}</span>
        <input type="text" class="admin-input" id="task-source-input" data-focusable value="${esc(url)}"
          ${canEdit ? '' : 'readonly'} spellcheck="false" autocomplete="off"
          placeholder="${esc(tx.placeholder)}" style="width:100%; font-family:monospace;">
      </label>
      <p id="task-source-help" style="margin:.5rem 0 0; font-size:.8rem; opacity:.75;">
        ${canEdit
          ? esc(tx.help)
          : esc(lockedReason || 'Solo se puede cambiar mientras la tarea espera en la cola.')}
      </p>
      <p id="task-source-error" role="alert" style="margin:.5rem 0 0; color:#f87171; min-height:1.1em;"></p>
      <div style="display:flex; justify-content:flex-end; gap:.6rem; flex-wrap:wrap; margin-top:.75rem;">
        <button type="button" class="btn-secondary" data-focusable id="modal-cancel-btn">${canEdit ? 'Cancelar' : 'Cerrar'}</button>
        <button type="button" class="btn-secondary" data-focusable id="task-source-copy" ${url ? '' : 'disabled'}>📋 Copiar</button>
        <button type="button" class="btn-secondary" data-focusable id="task-source-open" ${url ? '' : 'disabled'}>${esc(tx.openLabel)}</button>
        ${canEdit ? '<button type="button" class="btn-primary" data-focusable id="task-source-save">Guardar</button>' : ''}
      </div>${keyBlock}
    </div>`;
  document.body.appendChild(overlay);
  openModal = overlay;

  const input = overlay.querySelector('#task-source-input');
  const errEl = overlay.querySelector('#task-source-error');
  const saveBtn = overlay.querySelector('#task-source-save');

  const close = () => {
    overlay.remove();
    if (openModal === overlay) openModal = null;
    document.removeEventListener('keydown', onKey, true);
    if (returnFocus?.isConnected) returnFocus.focus?.({ preventScroll: true });
  };
  const onKey = (e) => {
    if (!overlay.isConnected) { document.removeEventListener('keydown', onKey, true); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  };
  document.addEventListener('keydown', onKey, true);

  overlay.querySelector('#modal-cancel-btn').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  overlay.querySelector('#task-source-copy').addEventListener('click', async () => {
    const value = input.value.trim();
    try {
      await navigator.clipboard.writeText(value);
      errEl.style.color = '#34d399';
      errEl.textContent = 'Enlace copiado';
    } catch (_) {
      input.removeAttribute('readonly');
      input.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) {}
      if (!canEdit) input.setAttribute('readonly', '');
      errEl.style.color = ok ? '#34d399' : '#f87171';
      errEl.textContent = ok ? 'Enlace copiado' : 'No se pudo copiar: selecciona el texto del campo';
    }
  });

  overlay.querySelector('#task-source-open').addEventListener('click', () => {
    const value = input.value.trim();
    if (!/^https?:\/\/|^tg:\/\//i.test(value)) return;
    window.open(value, '_blank', 'noopener');
  });

  saveBtn?.addEventListener('click', async () => {
    const value = input.value.trim();
    errEl.style.color = '#f87171';
    errEl.textContent = '';
    if (!value) { errEl.textContent = 'Escribe un enlace'; return; }
    if (value === url) { close(); return; }
    saveBtn.disabled = true;
    const prevText = saveBtn.textContent;
    saveBtn.textContent = 'Comprobando…';
    try {
      await onSave(value);
      close();
    } catch (err) {
      errEl.textContent = err?.message || String(err);
      saveBtn.disabled = false;
      saveBtn.textContent = prevText;
      input.focus?.({ preventScroll: true });
    }
  });

  const keyInput = overlay.querySelector('#task-source-key');
  const keyMsg = overlay.querySelector('#task-source-key-msg');
  const keySave = overlay.querySelector('#task-source-key-save');
  overlay.querySelector('#task-source-key-show')?.addEventListener('click', (e) => {
    const show = keyInput.type === 'password';
    keyInput.type = show ? 'text' : 'password';
    e.currentTarget.textContent = show ? '🙈 Ocultar' : '👁 Mostrar';
  });
  const saveKey = async () => {
    if (!canEditKey || !keySave || keySave.disabled) return;
    const value = keyInput.value.trim();
    keyMsg.style.color = '#f87171';
    keyMsg.textContent = '';
    if (!value) { keyMsg.textContent = 'Escribe la clave API nueva'; keyInput.focus?.({ preventScroll: true }); return; }
    keySave.disabled = true;
    const prevText = keySave.textContent;
    keySave.textContent = 'Comprobando…';
    try {
      const res = await keyEditor.onSave(value);
      keyInput.value = '';
      keyMsg.style.color = '#34d399';
      keyMsg.textContent = res?.message || 'Clave cambiada';
      if (res?.url !== undefined) input.value = res.url;
      setTimeout(() => { if (overlay.isConnected) close(); }, 1200);
    } catch (err) {
      keyMsg.textContent = err?.message || String(err);
      keySave.disabled = false;
      keySave.textContent = prevText;
      keyInput.focus?.({ preventScroll: true });
    }
  };
  keySave?.addEventListener('click', saveKey);
  keyInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveKey(); } });

  setTimeout(() => {
    const first = canEdit ? input : canEditKey ? keyInput : overlay.querySelector('#task-source-copy:not([disabled])') || overlay.querySelector('#modal-cancel-btn');
    first?.focus?.({ preventScroll: true });
    first?.classList?.add('dpad-focused');
  }, 50);
  return { close };
}
