// src/player/memDiag.js
// v0.9.93: qué memoria retiene la capa JavaScript mientras se reproduce (para el informe [salud] de
// ExoPlayer cada 15 s). Sirve para distinguir una fuga de verdad de la basura que el recolector aún no ha
// pasado a recoger:
//  - «trozos»: bloques de Telegram ya descargados que guardan las cachés de lectura anticipada (acotado).
//  - «sockets»: conexiones de Telegram abiertas y bytes recibidos sin leer todavía.
//  - «pendientes»: peticiones que GramJS sigue esperando en las conexiones paralelas.
//  - «descifrado»: bloques esperando a un Worker de IGE.
// Si la línea «web» del informe sube y estos números se mantienen, lo que crece es basura temporal
// (copias de cada bloque) y no datos retenidos por la app.
import { getHeldChunkStats } from './readAhead.js';
import { getPendingRequestStats } from './tgSenderPool.js';
import { getSocketStats } from '../core/tgFastTransport.js';
import { getIgeJobCount } from '../core/igeWorkerPool.js';

const mb = (b) => (Number(b) / 1048576).toFixed(0);

export function memBreakdown() {
  const out = {};
  try { out.chunks = getHeldChunkStats(); } catch (_) { /* sin datos */ }
  try { out.sockets = getSocketStats(); } catch (_) { /* sin datos */ }
  try { out.requests = getPendingRequestStats(); } catch (_) { /* sin datos */ }
  try { out.igeJobs = getIgeJobCount(); } catch (_) { /* sin datos */ }
  return out;
}

/** Texto corto para el log: « · JS retiene: trozos 22 MB (1 caché) · sockets 9 (0 MB sin leer) …». */
export function memBreakdownText() {
  const m = memBreakdown();
  const parts = [];
  if (m.chunks) parts.push(`trozos ${mb(m.chunks.bytes)} MB (${m.chunks.stores} caché${m.chunks.stores === 1 ? '' : 's'})`);
  if (m.sockets) parts.push(`sockets ${m.sockets.open} abiertos (${mb(m.sockets.queuedBytes)} MB sin leer, ${m.sockets.created} creados)`);
  if (m.requests) parts.push(`pendientes Telegram ${m.requests.pending}${m.requests.queued ? ` (+${m.requests.queued} en cola)` : ''} en ${m.requests.lanes} conexiones`);
  if (m.igeJobs != null) parts.push(`descifrado ${m.igeJobs} en espera`);
  return parts.length ? `JS retiene: ${parts.join(' · ')}` : '';
}
