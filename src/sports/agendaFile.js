// src/sports/agendaFile.js
// Archivo diario de la agenda en "Eventos::Deportes::tgstorage".
// En vez de copiar cada mensaje de las fuentes al canal (lo llenaba de duplicados), se guarda UN
// documento por día: tgvideo-agenda-AAAA-MM-DD.html
//  · Al abrirlo desde Telegram se ve una tabla con horas, eventos y enlaces que se pueden pulsar.
//  · Dentro lleva los datos en JSON (<script type="application/json" id="tgvideo-agenda">), que es
//    lo que lee la app: así se cargan los eventos del día con una sola descarga pequeña.
// Cada actualización REEMPLAZA el documento del mismo mensaje (se edita), no envía otro.
import { Api } from 'telegram';
import { classifyLink, isViewableLink } from './eventsParser.js';

export const AGENDA_PREFIX = 'tgvideo-agenda-';
export const AGENDA_FORMAT = 'tgvideo-agenda';
const AGENDA_VERSION = 1;
const JSON_RE = /<script[^>]*id="tgvideo-agenda"[^>]*>([\s\S]*?)<\/script>/i;

function pad2(n) { return String(n).padStart(2, '0'); }

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Identificador del día de la agenda: AAAA-MM-DD (o el rango del modo pruebas). */
export function agendaDayId(range) {
  if (range?.isTest) return `${range.from}_${range.to || range.from}`;
  const d = new Date((range?.startSec || Math.floor(Date.now() / 1000)) * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function agendaFileName(dayId) {
  return `${AGENDA_PREFIX}${dayId}.html`;
}

/** Nombre del documento de un mensaje de Telegram ('' si no tiene). */
export function documentFileName(msg) {
  const attrs = msg?.media?.document?.attributes || [];
  const a = attrs.find(x => x?.className === 'DocumentAttributeFilename' || x?.fileName);
  return a?.fileName ? String(a.fileName) : '';
}

/** ¿Es el archivo de agenda de ese día? (sin día: cualquier archivo de agenda) */
export function isAgendaMessage(msg, dayId) {
  const name = documentFileName(msg);
  if (!name.startsWith(AGENDA_PREFIX)) return false;
  return dayId ? name === agendaFileName(dayId) : true;
}

function normTitle(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
}

/** Huella de un evento guardado (fuente + hora + título + enlaces). */
export function storedEventFingerprint(ev) {
  return `${ev.sourceKey || ''}|${ev.time || ''}|${normTitle(ev.title)}|${[...(ev.links || [])].sort().join(',')}`;
}

/** Huella de toda la lista: si no cambia, no se vuelve a subir el archivo. */
export function agendaHash(events) {
  const txt = (events || []).map(storedEventFingerprint).sort().join('\n');
  let h = 5381;
  for (let i = 0; i < txt.length; i++) h = ((h * 33) ^ txt.charCodeAt(i)) >>> 0;
  return `${(events || []).length}_${h.toString(36)}`;
}

/** Solo los campos que hacen falta (el archivo se mantiene pequeño). */
export function compactStoredEvent(ev) {
  const out = {
    title: String(ev.title || ''),
    time: ev.time || '',
    minutes: ev.minutes != null && !isNaN(ev.minutes) ? ev.minutes : null,
    competition: ev.competition || '',
    links: [...new Set(ev.links || [])],
    sourceKey: ev.sourceKey || '',
    sourceTitle: ev.sourceTitle || '',
  };
  if (ev.sport) out.sport = ev.sport;
  if (ev.messageId) out.messageId = ev.messageId;
  if (ev.headers && typeof ev.headers === 'object' && Object.keys(ev.headers).length) out.headers = ev.headers;
  // v0.9.95: eventos que solo trae la guía de TV (enlaces de Telegra.ph) también van en el archivo
  if (ev.fromGuide) out.fromGuide = true;
  if (ev.linkNames && typeof ev.linkNames === 'object' && Object.keys(ev.linkNames).length) out.linkNames = ev.linkNames;
  return out;
}

function linkLabel(url) {
  try { return classifyLink(url)?.label || 'Enlace'; } catch (_) { return 'Enlace'; }
}

/**
 * HTML del archivo. `display` son los eventos ya combinados (lo que se ve en la tabla);
 * `payload.events` son los eventos por fuente (lo que lee la app para poder actualizarlos).
 */
export function buildAgendaHtml(payload, display = []) {
  const updated = new Date(payload.updatedAt || Date.now());
  const rows = display.map(ev => `
      <tr>
        <td class="h">${esc(ev.time || '—')}</td>
        <td><strong>${esc(ev.title)}</strong>${ev.competition ? `<br><small>${esc(ev.competition)}</small>` : ''}${ev.sources?.length ? `<br><small class="s">${esc(ev.sources.join(' · '))}</small>` : ''}</td>
        <td>${(ev.links || []).filter(isViewableLink).map((u, i) => `<a href="${esc(u)}">${esc(linkLabel(u))} ${i + 1}</a>`).join('<br>')}</td>
      </tr>`).join('');
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agenda deportiva ${esc(payload.dayLabel || payload.day)}</title>
<style>
  body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:16px;background:#111;color:#eee}
  h1{font-size:1.25rem;margin:0 0 4px} p{margin:0 0 14px;color:#aaa;font-size:.9rem}
  table{width:100%;border-collapse:collapse} td{padding:8px 6px;border-bottom:1px solid #2a2a2a;vertical-align:top}
  td.h{font-weight:700;white-space:nowrap;color:#ff5252} small{color:#aaa} small.s{color:#777}
  a{color:#64b5f6;text-decoration:none;white-space:nowrap}
</style>
</head>
<body>
<h1>📅 Agenda deportiva · ${esc(payload.dayLabel || payload.day)}</h1>
<p>${display.length} eventos · actualizada a las ${pad2(updated.getHours())}:${pad2(updated.getMinutes())} · TGVideo</p>
<table>${rows || '<tr><td>No hay eventos.</td></tr>'}
</table>
<script type="application/json" id="tgvideo-agenda">${json}</script>
</body>
</html>`;
}

/** Datos de un archivo de agenda (null si no es válido). */
export function parseAgendaHtml(text) {
  const m = String(text || '').match(JSON_RE);
  if (!m) return null;
  try {
    const data = JSON.parse(m[1]);
    if (data?.format !== AGENDA_FORMAT || !Array.isArray(data.events)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

export function newAgendaPayload(dayId, dayLabel, events) {
  return {
    format: AGENDA_FORMAT,
    version: AGENDA_VERSION,
    day: dayId,
    dayLabel,
    updatedAt: Date.now(),
    hash: agendaHash(events),
    events,
  };
}

/** Descarga y lee el archivo de un mensaje. */
export async function readAgendaMessage(client, msg, timeoutMs = 10000) {
  const bytes = await Promise.race([
    client.downloadMedia(msg.media, {}),
    new Promise((_, rej) => setTimeout(() => rej(new Error('Tiempo de espera agotado al descargar la agenda')), timeoutMs)),
  ]);
  if (!bytes) return null;
  const data = parseAgendaHtml(new TextDecoder('utf-8').decode(bytes));
  if (!data) return null;
  return { ...data, messageId: msg.id, editDate: Number(msg.editDate || msg.date || 0) };
}

function agendaCaption(payload, count) {
  const d = new Date(payload.updatedAt || Date.now());
  return `📅 Agenda deportiva TGVideo · ${payload.dayLabel || payload.day}\n${count} eventos · actualizada a las ${pad2(d.getHours())}:${pad2(d.getMinutes())}\n#tgvideo_agenda`;
}

/**
 * Sube el archivo. Si ya hay mensaje del día se reemplaza su documento (edición);
 * si no se puede editar, se envía uno nuevo. Devuelve el id del mensaje que queda.
 */
export async function writeAgendaFile(client, peer, { messageId, payload, display }) {
  const fileName = agendaFileName(payload.day);
  const html = buildAgendaHtml(payload, display);
  const file = new File([html], fileName, { type: 'text/html' });
  const uploaded = await client.uploadFile({ file, workers: 1 });
  const caption = agendaCaption(payload, display.length);
  const attributes = [new Api.DocumentAttributeFilename({ fileName })];

  if (messageId) {
    try {
      await client.invoke(new Api.messages.EditMessage({
        peer,
        id: messageId,
        message: caption,
        media: new Api.InputMediaUploadedDocument({ file: uploaded, mimeType: 'text/html', attributes, forceFile: true }),
      }));
      return messageId;
    } catch (err) {
      const code = err?.errorMessage || err?.message || '';
      if (/MESSAGE_NOT_MODIFIED/i.test(code)) return messageId;
      console.warn('[agenda] No se pudo reemplazar el archivo del día; se envía uno nuevo:', code);
    }
  }
  const sent = await client.sendFile(peer, { file: uploaded, caption, forceDocument: true, attributes });
  return sent?.id || null;
}
