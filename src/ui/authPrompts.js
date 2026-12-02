// src/ui/authPrompts.js
// Pantallas de entrada de datos del inicio de sesión de Telegram (teléfono, código, 2FA, credenciales API).
// Extraídas de main.js sin cambios de comportamiento para mantenerlo por debajo de 1500 líneas.

function showScreen(html) {
  const app = document.getElementById('app');
  if (app) app.innerHTML = html;
  window.scrollTo(0, 0);
}

export function promptUI(title, placeholder = '', type = 'text') {
  return new Promise((resolve) => {
    showScreen(`<div class="screen center"><h2>${title}</h2><input id="prompt-input" type="${type}" placeholder="${placeholder}" style="margin:1.5rem 0;padding:0.8rem 1rem;width:min(320px,90%);font-size:1.1rem;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#fff;" /><button id="prompt-ok" class="btn">Continuar</button></div>`);
    const input = document.getElementById('prompt-input');
    const submit = () => resolve(input?.value?.trim() || '');
    input?.focus();
    document.getElementById('prompt-ok')?.addEventListener('click', submit);
    input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
}

export function promptPhoneUI() {
  return new Promise((resolve) => {
    showScreen(`<div class="screen center"><h2>Número de teléfono</h2><p style="color:#aaa;font-size:0.95rem;margin-top:0.4rem;">Introduce tu prefijo y tu número de Telegram:</p><div style="display:flex;gap:0.6rem;margin:1.5rem 0;width:min(340px,92%);align-items:center;justify-content:center;"><input id="prompt-phone-prefix" type="tel" inputmode="tel" data-focusable value="+34" style="padding:0.8rem 0.6rem;width:76px;text-align:center;font-size:1.1rem;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#fff;" /><input id="prompt-phone-num" type="tel" inputmode="tel" data-focusable placeholder="600 000 000" style="flex:1;padding:0.8rem 1rem;font-size:1.1rem;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#fff;" /></div><button id="prompt-ok" class="btn" data-focusable>Continuar</button></div>`);
    const prefixInput = document.getElementById('prompt-phone-prefix');
    const numInput = document.getElementById('prompt-phone-num');
    numInput?.focus();
    const submit = () => {
      let pref = prefixInput?.value?.trim() || '+34';
      if (!pref.startsWith('+')) pref = '+' + pref;
      const num = numInput?.value?.replace(/\s+/g, '').trim();
      if (num) resolve(pref + num);
    };
    document.getElementById('prompt-ok')?.addEventListener('click', submit);
    numInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    prefixInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') numInput?.focus(); });
  });
}

export function promptCodeUI() {
  return new Promise((resolve) => {
    showScreen(`<div class="screen center"><h2>Código de Telegram</h2><p style="color:#aaa;font-size:0.95rem;margin-top:0.4rem;">Introduce el código numérico recibido en Telegram:</p><input id="prompt-input" type="tel" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" data-focusable placeholder="12345" style="margin:1.5rem 0;padding:0.8rem 1rem;width:min(240px,90%);text-align:center;letter-spacing:0.3em;font-size:1.4rem;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#fff;" /><button id="prompt-ok" class="btn" data-focusable>Continuar</button></div>`);
    const input = document.getElementById('prompt-input');
    const submit = () => resolve(input?.value?.trim() || '');
    input?.focus();
    document.getElementById('prompt-ok')?.addEventListener('click', submit);
    input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
}

export function promptApiCredentialsUI() {
  return new Promise((resolve) => {
    showScreen(`<div class="screen center" style="max-width:440px;margin:0 auto;text-align:center;"><h2>Configurar Telegram API</h2><p style="color:#aaa;font-size:0.9rem;margin:0.5rem 0 1.2rem;line-height:1.4;">Esta APK no tiene las credenciales incrustadas.<br>Introduce tu API ID y Hash de <strong style="color:#fff;">my.telegram.org</strong>:</p><div style="display:flex;flex-direction:column;gap:0.8rem;width:100%;align-items:center;"><input id="prompt-api-id" type="number" placeholder="API ID (ej: 1234567)" style="padding:0.8rem 1rem;width:min(320px,90%);font-size:1rem;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#fff;" /><input id="prompt-api-hash" type="text" placeholder="API Hash (32 caracteres)" style="padding:0.8rem 1rem;width:min(320px,90%);font-size:1rem;border-radius:8px;border:1px solid #444;background:#1a1a1a;color:#fff;" /><button id="prompt-api-ok" class="btn" style="margin-top:0.4rem;width:min(320px,90%);">Guardar y Conectar</button></div></div>`);
    const idInput = document.getElementById('prompt-api-id');
    const hashInput = document.getElementById('prompt-api-hash');
    idInput?.focus();
    const submit = () => {
      const id = idInput?.value?.trim();
      const hash = hashInput?.value?.trim();
      if (id && hash) resolve({ apiId: id, apiHash: hash });
    };
    document.getElementById('prompt-api-ok')?.addEventListener('click', submit);
    hashInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    idInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') hashInput?.focus(); });
  });
}
