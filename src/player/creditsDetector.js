// src/player/creditsDetector.js
// Busca en los capítulos del vídeo el inicio de los créditos (p. ej. «Créditos», «End Credits»,
// «Ending», «Outro») para mostrar antes el aviso de siguiente episodio o película.
import { getStream, peekRange } from './stream.js';
import { readChapters } from './chapterParser.js';

const CREDITS_RE = /(cr[eé]dit|credits|ending|end\s*titles?|outro|closing|gen[eé]rico|rodaje|cierre)/i;
const EXACT_RE = /^(ed|fin|end|the end)\s*\d*$/i;
const CACHE = new Map(); // nombre+tamaño -> lista de tiempos (segundos)

export function creditsCandidates(chapters = []) {
  return chapters
    .filter(c => CREDITS_RE.test(c.title || '') || EXACT_RE.test(String(c.title || '').trim()))
    .map(c => c.start);
}

/**
 * Lee los capítulos en segundo plano tras un pequeño retraso (para no competir con el arranque)
 * y llama a onFound(listaDeTiempos). Devuelve una función para cancelarlo.
 */
export function scheduleCreditsDetection(stream, onFound, delayMs = 15000) {
  const s0 = stream?.id ? getStream(stream.id) : null;
  if (!s0 || typeof onFound !== 'function') return () => {};
  const key = `${s0.name || ''}:${s0.size || 0}`;
  if (CACHE.has(key)) {
    onFound(CACHE.get(key));
    return () => {};
  }
  let cancelled = false;
  const timer = setTimeout(async () => {
    const s = getStream(stream.id);
    if (cancelled || !s || s.closed) return;
    try {
      const chapters = await readChapters((a, b) => peekRange(s, a, b), s.size);
      if (cancelled || s.closed) return;
      const list = creditsCandidates(chapters);
      CACHE.set(key, list);
      if (chapters.length) {
        console.info(`[credits] ${chapters.length} capítulos; créditos en: ${list.length ? list.map(t => Math.round(t) + 's').join(', ') : 'no marcados'}`);
      }
      onFound(list);
    } catch (e) {
      console.warn('[credits] No se pudieron leer los capítulos:', e?.message || e);
    }
  }, delayMs);
  return () => { cancelled = true; clearTimeout(timer); };
}
