// src/metadata/tmdb.js
import { createKV } from "../core/kv.js";
import { getTmdbKey, isTvdbConfigured } from "../settings/global.js";
import { fetchTvdbSeasonEpisodes } from "./tvdb.js";
import { getOverride, getOverrideByTmdbId, setOverride, removeOverride } from "./overrides.js";
import { isSeriesSynopsis, isGenericEpisodeTitle, parseEpisode, identifiedMediaKind } from "../library/parse.js";
const kv = createKV();
const API = "https://api.themoviedb.org/3";
const IMAGE = "https://image.tmdb.org/t/p/";

const VALID_YEAR_RE = /(?:19\d{2}|20[0-2]\d|2030)/;

export function extractTitleAndYear(name = "") {
  let str = String(name || "").trim();
  try { str = decodeURIComponent(str); } catch (_) {}

  // 1. Quitar extensiones de vídeo
  while (/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts)$/i.test(str)) {
    str = str.replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts)$/i, "").trim();
  }

  // 0. Eliminar prefijos numéricos iniciales tipo "15-", "1-", "01 -", respetando años como "2013 - ..." o "1984"
  str = str.replace(/^\s*(?!(?:19\d{2}|20[0-3]\d)\s*[-_–—]\s*[a-zA-Z])\d{1,3}\s*[-_–—]\s*/, "");

  // Reemplazar de entrada guiones bajos, "ª" y normalizar separadores
  str = str.replace(/ª/g, " ");
  str = str.replace(/[_]+/g, " ");

  // 2. Extraer año explícito entre paréntesis o corchetes: (1996), [2026], etc.
  let year = null;
  const parenMatches = [...str.matchAll(/[\(\[]\s*((?:19\d{2}|20[0-3]\d))\s*[\)\]]/g)];
  if (parenMatches.length > 0) {
    const lastMatch = parenMatches[parenMatches.length - 1];
    year = lastMatch[1];
    str = str.slice(0, lastMatch.index) + " " + str.slice(lastMatch.index + lastMatch[0].length);
  }

  // 3. Eliminar etiquetas de calidad y códec entre corchetes o paréntesis
  const qualityKw = "(?:bluray|brrip|bdrip|dvdrip|dvd|webrip|web[- ]?dl|hdtv|hdrip|microhd|remux|rip|\\d{3,4}p|[248]k|uhd|\\d{3,4}x\\d{3,4}|\\d{3,4}p?x26[45]|x26[45]|h26[45]|hevc|aac|ac3|eac3|dts|dts-hd|truehd|mp3|flac|dual|multi|castellano|cast|cas|latino|lat|spanish|spa|esp|sub|subs|vose|ita|eng|french|proper|repack|yts|yify|rarbg)";
  const bracketQualityRe = new RegExp("\\[[^\\]]*" + qualityKw + "[^\\]]*\\]", "gi");
  const parenQualityRe = new RegExp("\\([^\\)]*" + qualityKw + "[^\\)]*\\)", "gi");
  str = str.replace(bracketQualityRe, " ").replace(parenQualityRe, " ");

  // 4. Eliminar códigos de episodios: S01E02, 1x02, T7 C14, T01, E04, Temporada 3, capítulo 2, etc.
  // Si está al INICIO: eliminar solo el prefijo del episodio para conservar el título que viene detrás (ej: 1x01 - Castle Rock, T7 C14 - Aida)
  str = str.replace(/^\s*(?:[ST]\d{1,2}[\s,–—.:_-]*[EC]\d{1,4}|\d{1,2}\s*x\s*\d{1,4}|(?:T(?:emp(?:orada)?)?|S(?:eason)?)\b[\s,–—.:_-]*\d{1,2}[\s,–—.:_-]*(?:[EC]|ep|cap(?:[ií]tulo)?|ch(?:apter)?)?[\s,–—.:_-]*\d{1,4}|(?:ep(?:isodio)?|cap(?:[ií]tulo)?)\b[\s,–—.:_-]*\d{1,4})\s*[-–—:._]*\s*/i, " ");
  // Si está en medio o al final: eliminar desde el código del episodio hasta el final
  // \b inicial: antes "The Gallerist 2026" → "The Galleris" (la "t" final + año se leía como T20 E26)
  str = str.replace(/\b(?:[ST]\d{1,2}[\s,–—.:_-]*[EC]\d{1,4}|\d{1,2}\s*x\s*\d{1,4}|(?:T(?:emp(?:orada)?)?|S(?:eason)?)\b[\s,–—.:_-]*\d{1,2}[\s,–—.:_-]*(?:[EC]|ep|cap(?:[ií]tulo)?|ch(?:apter)?)?[\s,–—.:_-]*\d{1,4}|(?:ep(?:isodio)?|cap(?:[ií]tulo)?)\b[\s,–—.:_-]*\d{1,4}).*/i, " ");
  str = str.replace(/\d{1,2}x\d{1,4}.*/i, " ");

  // 5. Eliminar desde la primera palabra clave suelta de calidad hasta el final
  const bareQualityRe = new RegExp(`\\b${qualityKw}\\b.*`, "i");
  str = str.replace(bareQualityRe, " ");

  // 6. Si aún no hay año entre paréntesis, buscar año suelto al FINAL del texto
  if (!year) {
    const trailingYearMatch = str.match(/\s+((?:19\d{2}|20[0-3]\d))\s*$/);
    if (trailingYearMatch) {
      const candidateTitle = str.slice(0, trailingYearMatch.index).trim();
      if (candidateTitle.length > 1) {
        year = trailingYearMatch[1];
        str = candidateTitle;
      }
    }
  }

  // 6b. Si el año está al INICIO del texto (ej: "1987-ACCION-POCOBOR" o "1987 Pelicula")
  if (!year) {
    const leadingYearMatch = str.match(/^\s*((?:19\d{2}|20[0-3]\d))\s*[-_–—.\s]\s*(.*)$/);
    if (leadingYearMatch && leadingYearMatch[2].trim()) {
      year = leadingYearMatch[1];
      str = leadingYearMatch[2].trim();
    }
  }

  // 6c. Si aún no hay año, buscar si quedó un año (1900-2039) aislado dentro del texto
  if (!year) {
    const yearMatch = str.match(/\b((?:19\d{2}|20[0-3]\d))\b/);
    if (yearMatch) {
      const candidateTitle = str.slice(0, yearMatch.index).trim();
      if (candidateTitle.length > 1) {
        year = yearMatch[1];
        str = candidateTitle;
      }
    }
  }

  // 7. Limpiar corchetes o paréntesis residuales y espacios
  str = str.replace(/\[[^\]]*\]/g, " ").replace(/\([^)]*\)/g, " ").replace(/[\[\]\(\)]/g, " ");

  // 8. Normalizar separadores sin destruir puntos en siglas/abreviaturas como "L.A."
  str = str.replace(/([a-zA-Z0-9]{2,})\.([a-zA-Z0-9]{2,})/g, "$1 $2");
  str = str.replace(/[-–—\s.]+$/, "").replace(/^\s*[-–—.]+/, "").replace(/\s+/g, " ").trim();

  return { title: str || name, year };
}

/**
 * Extrae título y año del caption del mensaje (respaldo cuando el nombre de archivo no identifica).
 * Formato habitual: "Taxi Driver (1976) Drama | Crimen. Película de culto\n\nSinopsis\n..."
 * Devuelve una lista de candidatos { title, year } ordenados de más a menos fiable.
 */
// Telegram guarda los emojis personalizados (Premium) como un emoji "de respaldo" en el texto.
// Los canales que escriben títulos con letras-emoji (🅰️, 🩸, 2️⃣…) producen texto ilegible
// que no sirve como título. Se eliminan emojis, keycaps (2️⃣), banderas y modificadores.
const KEYCAP_RE = /[0-9#*]\uFE0F?\u20E3/gu;
const EMOJI_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}\uFE0E\uFE0F\u200D\u20E3]/gu;
export function stripEmojiText(value = "") {
  return String(value || "").replace(KEYCAP_RE, " ").replace(EMOJI_RE, " ").replace(/[ \t]+/g, " ").trim();
}
const countLetters = (value = "") => (String(value).match(/\p{L}/gu) || []).length;

// Líneas de caption que solo contienen géneros ("💎 ACCIÓN", "Drama | Crimen", "Ciencia ficción, Aventura").
// No son títulos: antes "ACCIÓN" se buscaba en TMDB y acababa identificado como la serie "Accion".
const GENRE_WORDS = [
  "accion", "action", "aventura", "aventuras", "adventure", "animacion", "animation", "anime", "comedia", "comedy",
  "drama", "terror", "horror", "thriller", "suspense", "suspenso", "misterio", "mystery", "intriga", "romance",
  "romantica", "romantico", "ciencia ficcion", "ciencia-ficcion", "sci-fi", "scifi", "science fiction", "fantasia",
  "fantastico", "fantasy", "crimen", "crime", "policiaca", "policiaco", "policial", "belica", "belico", "guerra", "war",
  "western", "oeste", "documental", "documentary", "musical", "musica", "music", "familia", "familiar", "family",
  "infantil", "kids", "historia", "historica", "historico", "history", "biografia", "biografica", "biografico",
  "biography", "biopic", "deporte", "deportes", "sport", "sports", "catastrofe", "cine negro", "noir", "artes marciales",
  "erotica", "erotico", "adolescente", "juvenil", "superheroes", "zombies", "slasher", "gore", "sobrenatural",
  "psicologico", "psicologica", "politico", "politica", "religioso", "cine", "pelicula", "peliculas", "serie", "series",
];
const GENRE_SET = new Set(GENRE_WORDS);
const foldText = (value = "") => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
export function isGenreOnlyLine(line = "") {
  const parts = foldText(stripEmojiText(line))
    .replace(/^(?:g[eé]neros?|genres?)\s*[:\-]\s*/i, "")
    .split(/\s*(?:[|,/·•;+]|\s-\s|\sy\s|\s&\s|\sand\s)\s*/)
    .map(x => x.replace(/[^a-z\- ]/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every(x => GENRE_SET.has(x) || isGenreWordRun(x));
}
// "THRILLER SUSPENSE", "ACCIÓN DRAMA", "CIENCIA FICCION TERROR": varios géneros separados solo por espacios
function isGenreWordRun(part = "") {
  const words = part.split(" ").filter(Boolean);
  if (words.length < 2) return false;
  for (let i = 0; i < words.length;) {
    if (i + 1 < words.length && GENRE_SET.has(`${words[i]} ${words[i + 1]}`)) { i += 2; continue; }
    if (GENRE_SET.has(words[i])) { i += 1; continue; }
    return false;
  }
  return true;
}

// Año suelto en una línea sin texto ("🍿 2.025 10⭐️", "📅 2025"): admite el punto de millares.
function captionStandaloneYear(line = "") {
  if (countLetters(stripEmojiText(line)) >= 2) return null;
  const m = String(line).match(/(?:^|[^\d.,])((?:19|20)\d{2}|[12][.,]\d{3})(?![\d])/);
  if (!m) return null;
  const y = m[1].replace(/[.,]/g, "");
  return /^(?:19\d{2}|20[0-3]\d)$/.test(y) ? y : null;
}

const MATCH_STOPWORDS = new Set(["the", "and", "los", "las", "del", "una", "uno", "con", "por", "para", "que", "of", "de", "la", "el", "en", "y", "a"]);
const matchWords = (value = "") => foldText(value).replace(/½/g, " 1/2 ").split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !MATCH_STOPWORDS.has(w));
/**
 * ¿Los metadatos (nombre/título TMDB) se parecen a alguno de los nombres que tiene el archivo?
 * Sirve para descartar identificaciones absurdas (p. ej. "Jurassic World. El renacer" → serie "Accion").
 */
export function metadataMatchesNames(meta, names = []) {
  if (!meta) return false;
  const metaNames = [meta.name, meta.title, meta.original_name, meta.original_title, meta.originalTitle].filter(Boolean);
  const cands = (names || []).filter(n => n && String(n).trim().length >= 2);
  if (!metaNames.length || !cands.length) return true; // Sin datos para comparar: no se descarta
  for (const mn of metaNames) {
    const nm = normalize(mn);
    const mw = new Set(matchWords(mn));
    for (const c of cands) {
      const nc = normalize(c);
      if (!nm || !nc) continue;
      if (nm === nc) return true;
      if (nm.length >= 4 && nc.length >= 4 && (nm.includes(nc) || nc.includes(nm))) return true;
      // Palabras en común: no basta una palabra corta suelta ("año" ≠ "Un año más")
      const cw = [...new Set(matchWords(c))];
      const shared = cw.filter(w => mw.has(w));
      if (shared.length && shared.some(w => w.length >= 4) && shared.length / Math.min(cw.length, mw.size) >= 0.5) return true;
    }
  }
  return false;
}

export function extractTitlesFromCaption(caption = "") {
  const text = String(caption || "").replace(/\r/g, "");
  if (!text.trim()) return [];
  // Si la palabra Sinopsis/Synopsis está dentro del texto (incluso en la misma línea), cortamos a partir de ella
  const cleanText = text.split(/\b(?:sinopsis|synopsis|argumento|resumen)\b/i)[0];
  const skipLine = /^(sinopsis|synopsis|nombre de archivo|archivo|tmdb|imdb|puntuaci[oó]n|rating|secci[oó]n|g[eé]nero|duraci[oó]n|calidad|idioma|audio|subt[ií]tulos|resoluci[oó]n|codec|peso|tamano|tamaño|formato|temporada|episodio)\b/i;
  const promoPattern = /(@\w+|https?:\/\/|t\.me\/|telegram\.me\/|\b(unete|[uú]nete|canal|grupo|vip|password|contrase[nñ]a|aporte|descarga|s[ií]guenos|link|enlace|compartido|colabora|donaciones|servidor)\b)/i;

  const lines = cleanText.split("\n").map(l => stripEmojiText(l.replace(/[*_`~]+/g, "")).replace(/^[\s\p{Extended_Pictographic}🎬📽️🎞️▶️•·\-–—]+/u, "").trim()).filter(Boolean);
  const out = [];
  const captionYear = lines.map(captionStandaloneYear).find(Boolean) || null;
  // Líneas de ficha ("Año: 2010", "📅año 2023", "NOTA: -/10", "Nota Filmaffinity: 6'8") y avisos
  // ("ESTRENO EXCLUSIVO"): antes "Año" se buscaba en TMDB y daba la serie "Un año más".
  const labelLine = /^(?:a[ñn]o|year|fecha|nota|notas|filmaffinity|tmdb|imdb|pa[ií]s|director|direcci[oó]n|reparto|casting|guion|guionista|estreno|valoraci[oó]n|calificaci[oó]n|puntuaci[oó]n|edad|duraci[oó]n|g[eé]neros?|idiomas?|versi[oó]n|calidad|audio)\s*(?:[:：=]|\d|$)|^(?:a[ñn]o|year|fecha|nota|notas|filmaffinity|tmdb|imdb|pa[ií]s|director|direcci[oó]n|reparto|casting|guion|guionista|estreno|valoraci[oó]n|calificaci[oó]n|puntuaci[oó]n|edad|duraci[oó]n|g[eé]neros?|idiomas?|versi[oó]n|calidad|audio)(?:\s+\p{L}+){1,2}\s*[:：=]/iu;
  const noticeLine = /^(?:estreno(?:\s+exclusivo)?|exclusivo|novedad(?:es)?|nuevo|new|premiere|tr[aá]iler(?:\s.*)?)$/i;
  const push = (title, year) => {
    const t = String(title || "").replace(/[\s.:;,|\-–—]+$/, "").replace(/^[\s.:;,|\-–—]+/, "").replace(/\s+/g, " ").trim();
    if (t.length < 2 || t.length > 120) return;
    if (countLetters(t) < 2) return; // Sin letras reales (solo emojis/símbolos): no es un título
    if (promoPattern.test(t)) return; // Bloquear spam/promociones como nombres de películas
    if (isGenreOnlyLine(t)) return; // "ACCIÓN", "Drama | Crimen": géneros, no títulos
    if (labelLine.test(t) || noticeLine.test(t)) return;
    if (!out.some(o => o.title.toLowerCase() === t.toLowerCase() && o.year === (year || null))) out.push({ title: t, year: year || null });
  };

  // 1. Priorizar campos explícitos (ej: "Título: Inception (2010)" o "Nombre de archivo: Gladiator.mkv")
  for (const line of lines) {
    const mExplicit = line.match(/^(?:t[ií]tulo|pel[ií]cula|movie|nombre\s+de\s+archivo)\s*[:\-]\s*(.+)$/i);
    if (mExplicit) {
      const cand = mExplicit[1].trim();
      const parsed = extractTitleAndYear(cand);
      push(parsed.title, parsed.year);
    }
  }

  // 2. Líneas generales evitando publicidad
  for (const line of lines.slice(0, 4)) {
    if (/^(sinopsis|synopsis|argumento|resumen)\b/i.test(line)) break;
    if (skipLine.test(line) || promoPattern.test(line) || isGenreOnlyLine(line) || labelLine.test(line) || noticeLine.test(line)) continue;
    if (/^(?:t[ií]tulo|pel[ií]cula|movie|nombre\s+de\s+archivo)\s*[:\-]/i.test(line)) continue; // ya tratado arriba
    // 1) "Título (1976) ..." o "Título [1976] ..."
    const m = line.match(/^(.+?)\s*[\(\[]\s*((?:19\d{2}|20[0-3]\d))\s*[\)\]]/);
    if (m) { push(m[1], m[2]); continue; }
    // 2) "Título - 1976 ..." / "Título 1976 ..."
    const m2 = line.match(/^(.+?)\s*[-–—]?\s+((?:19\d{2}|20[0-3]\d))\b/);
    if (m2) { push(m2[1], m2[2]); continue; }
    // 3) Solo si contiene año o no es puramente palabras técnicas
    const seg = line.split(/\s+\|\s+|\.\s+|\s+[-–—]\s+/)[0];
    const parsed = extractTitleAndYear(seg);
    if (parsed.year || !/\b(1080p|720p|4k|dual|latino|castellano|dvdrip|x264|x265|hevc)\b/i.test(parsed.title)) {
      push(parsed.title, parsed.year);
    }
  }
  // Año en una línea aparte ("🍿 2.025 10⭐️"): se aplica a los títulos que no traían año
  if (captionYear) for (const o of out) if (!o.year) o.year = captionYear;
  return out.slice(0, 4);
}

export function cleanSearchName(name = "") {
  return extractTitleAndYear(name).title;
}

// Acepta solo un ID real: un número entero ("1562"), "movie:1562" / "tv/1399" o un enlace de themoviedb.org.
// Un título que empieza por números ("28 semanas después", "300", "21 Jump Street") NO es un ID:
// antes se tomaba el "28" inicial como TMDB #28 (Apocalypse Now).
export function parseTmdbId(value) {
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : null;
  const str = String(value || "").trim();
  if (!str) return null;
  const url = str.match(/themoviedb\.org\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?(?:tv|movie|collection)\/(\d+)/i);
  if (url) return Number(url[1]);
  const plain = str.match(/^(?:(?:tv|movie|collection)[:/]\s*)?(\d+)$/i);
  return plain ? Number(plain[1]) : null;
}
export function imageUrl(path, size = "w342") { return path?.startsWith("/") ? IMAGE + size + path : ""; }
async function request(path, params = {}, signal) {
  const key = getTmdbKey();
  if (!key) throw new Error("Introduce tu clave de TMDB en Ajustes globales.");
  const url = new URL(API + path);
  if (!("language" in params)) {
    url.searchParams.set("language", "es-ES");
  }
  for (const [name, value] of Object.entries(params)) {
    if (value === null || value === undefined) {
      url.searchParams.delete(name);
    } else {
      url.searchParams.set(name, value);
    }
  }
  const headers = {};
  if (key.includes(".")) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set("api_key", key);
  let attempts = 0;
  while (attempts < 4) {
    const response = await fetch(url, { headers, signal });
    if (response.status === 429) {
      attempts++;
      const retryHeader = Number(response.headers.get("Retry-After"));
      const waitSec = (!isNaN(retryHeader) && retryHeader > 0) ? retryHeader : attempts * 1.5;
      console.warn(`[tmdb] Límite de peticiones alcanzado (429). Esperando ${waitSec}s antes de reintentar (intento ${attempts}/4)...`);
      await new Promise(r => setTimeout(r, waitSec * 1000));
      continue;
    }
    if (!response.ok) throw new Error(response.status === 401 ? "La clave de TMDB no es válida." : `TMDB no disponible (${response.status}).`);
    return response.json();
  }
  throw new Error("TMDB no disponible (429: límite de peticiones excedido tras varios reintentos).");
}
// Imágenes disponibles en TMDB para un título: { poster: [...], backdrop: [...], logo: [...] }
export async function fetchTmdbImages(type, id, signal) {
  const endpoint = type === "collection" ? "collection" : (type === "serie" || type === "tv" ? "tv" : "movie");
  const data = await request(`/${endpoint}/${id}/images`, { language: null }, signal);
  const rank = (x) => (x.iso_639_1 === "es" ? 0 : x.iso_639_1 === "en" ? 1 : !x.iso_639_1 ? 2 : 3);
  const build = (list = [], thumb, full) => [...list]
    .sort((a, b) => rank(a) - rank(b) || (b.vote_average || 0) - (a.vote_average || 0) || (b.vote_count || 0) - (a.vote_count || 0))
    .slice(0, 500)
    .map((x) => ({
      thumb: imageUrl(x.file_path, thumb),
      url: imageUrl(x.file_path, full),
      lang: x.iso_639_1 || "",
      vote: x.vote_average || 0,
      likes: x.vote_count || 0,
    }));
  return {
    poster: build(data?.posters, "w185", "w500"),
    backdrop: build(data?.backdrops, "w300", "w1280"),
    logo: build(data?.logos, "w300", "w500"),
  };
}

// Películas de una colección de TMDB (ordenadas por fecha de estreno)
export async function fetchTmdbCollectionParts(collectionId, signal) {
  if (!collectionId) return [];
  try {
    const data = await request(`/collection/${collectionId}`, {}, signal);
    return (data.parts || [])
      .map((p) => ({ id: p.id, name: p.title || p.name || "", date: p.release_date || "", poster: imageUrl(p.poster_path) }))
      .sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")));
  } catch (_) {
    return [];
  }
}

/**
 * Obtiene en orden cronológico los tráilers de las películas que componen una colección de TMDB.
 * @param {string|number} collectionId ID de la colección en TMDB.
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{ key: string, id: number, name: string, date: string }>>}
 */
export async function fetchCollectionMovieTrailers(collectionId, signal) {
  if (!collectionId) return [];
  const parts = await fetchTmdbCollectionParts(collectionId, signal);
  if (!parts || !parts.length) return [];

  const list = await Promise.all(
    parts.map(async (part) => {
      try {
        const key = await fetchTmdbTrailer("movie", part.id, signal);
        if (!key) return null;
        const year = part.date ? String(part.date).slice(0, 4) : "";
        const titleWithYear = year && !part.name.includes(year) ? `${part.name} (${year})` : part.name;
        return {
          key,
          id: part.id,
          name: titleWithYear,
          date: part.date || "",
        };
      } catch (_) {
        return null;
      }
    })
  );

  return list.filter(Boolean);
}

export async function validateTmdbKey() { return request("/configuration"); }

export async function fetchExternalIds(type, id, signal) {
  if (!id) return null;
  const endpoint = (type === "serie" || type === "tv") ? "tv" : "movie";
  try {
    return await request(`/${endpoint}/${id}/external_ids`, {}, signal);
  } catch (_) {
    return null;
  }
}

export async function fetchTvExternalIds(tvId, signal) {
  return fetchExternalIds("tv", tvId, signal);
}

const imdbMemoryCache = new Map();

function withTimeoutSignal(parentSignal, ms = 3500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      ctrl.abort();
    } else {
      parentSignal.addEventListener("abort", () => {
        clearTimeout(timer);
        ctrl.abort();
      }, { once: true });
    }
  }
  return ctrl.signal;
}

/**
 * Obtiene la puntuación pública oficial de IMDb por su ID (ej: "tt0111161").
 * Utiliza caché en memoria y KV, proxy público de Agregarr y fallback a Cinemeta.
 * @param {string} imdbId
 * @param {string} [type="movie"]
 * @param {AbortSignal} [signal]
 * @returns {Promise<number|null>}
 */
export async function fetchImdbRating(imdbId, type = "movie", signal) {
  if (!imdbId) return null;
  const rawId = String(imdbId).trim();
  const id = rawId.startsWith("tt") ? rawId : `tt${rawId}`;
  if (imdbMemoryCache.has(id)) {
    return imdbMemoryCache.get(id);
  }
  const cacheKey = `imdb_rating:${id}`;
  try {
    const cached = await kv.get(cacheKey).catch(() => null);
    if (cached != null && Number.isFinite(Number(cached)) && Number(cached) > 0) {
      const val = Number(cached);
      imdbMemoryCache.set(id, val);
      return val;
    }
  } catch (_) {}

  const reqSignal = withTimeoutSignal(signal, 3500);

  // 1. Agregarr (proxy de ratings públicos oficiales de IMDb actualizados a diario)
  try {
    const res = await fetch(`https://api.agregarr.org/api/ratings?id=${encodeURIComponent(id)}`, {
      signal: reqSignal,
    });
    if (res.ok) {
      const data = await res.json();
      const item = Array.isArray(data) ? data[0] : data;
      const score = item?.rating != null ? Number(item.rating) : null;
      if (score != null && Number.isFinite(score) && score > 0) {
        imdbMemoryCache.set(id, score);
        await kv.set(cacheKey, score).catch(() => {});
        return score;
      }
    }
  } catch (_) {}

  // 2. Cinemeta (catálogo público de metadatos de Stremio indexado por IMDb ID)
  try {
    const stremType = (type === "serie" || type === "tv" || type === "series") ? "series" : "movie";
    const res = await fetch(`https://v3-cinemeta.strem.io/meta/${stremType}/${encodeURIComponent(id)}.json`, {
      signal: reqSignal,
    });
    if (res.ok) {
      const data = await res.json();
      const score = data?.meta?.imdbRating != null ? Number(data.meta.imdbRating) : null;
      if (score != null && Number.isFinite(score) && score > 0) {
        imdbMemoryCache.set(id, score);
        await kv.set(cacheKey, score).catch(() => {});
        return score;
      }
    }
  } catch (_) {}

  return null;
}

export async function fetchTmdbTrailer(type, id, signal) {
  if (!id) return null;
  if (type === "collection") {
    const trailers = await fetchCollectionMovieTrailers(id, signal);
    return trailers[0]?.key || null;
  }
  const endpoint = type === "serie" || type === "tv" ? "tv" : "movie";
  try {
    const dataEs = await request(`/${endpoint}/${id}/videos`, {}, signal);
    const results = dataEs.results || [];
    let vid = results.find(v => v.site === "YouTube" && v.type === "Trailer")
      || results.find(v => v.site === "YouTube" && (v.type === "Teaser" || v.type === "Clip"));
    if (vid?.key) return vid.key;

    const dataEn = await request(`/${endpoint}/${id}/videos`, { language: "en-US" }, signal);
    const resultsEn = dataEn.results || [];
    vid = resultsEn.find(v => v.site === "YouTube" && v.type === "Trailer")
      || resultsEn.find(v => v.site === "YouTube" && (v.type === "Teaser" || v.type === "Clip"));
    return vid?.key || null;
  } catch (_) {
    return null;
  }
}

const normalize = s => String(s || "")
  .replace(/½/g, " 1/2 ")
  .replace(/ñ/g, "n").replace(/Ñ/g, "N")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]/g, "");

export async function setManualMetadata(title, metadata) {
  if (!title || !metadata) return null;
  const key = `manual_tmdb:${title.id}`;
  await kv.set(key, metadata).catch(e => console.warn("[tmdb] Error guardando identificación manual", e));
  // Sincronizar con otros dispositivos (sirve también para mensajes reenviados)
  await setOverride(title.id, metadata).catch(e => console.warn("[tmdb] Error guardando override", e));
  title.metadata = metadata;
  title.tmdbId = metadata.id;
  return metadata;
}

export async function clearManualMetadata(title) {
  if (!title) return;
  const key = `manual_tmdb:${title.id}`;
  await kv.del(key).catch(() => {});
  await removeOverride(title.id).catch(() => {});
  title.metadata = null;
  title.tmdbId = null;
}

export function parseAgeRatingFromTmdb(data, type) {
  if (!data) return "";
  const isTv = type === "tv" || type === "serie";
  if (!isTv && data.release_dates) {
    const results = data.release_dates?.results || [];
    const es = results.find(r => String(r.iso_3166_1 || '').toUpperCase() === "ES");
    const esCert = es?.release_dates?.find(d => d.certification && String(d.certification).trim())?.certification;
    if (esCert) return String(esCert).trim();

    const latam = results.find(r => ["MX", "AR", "CO", "CL"].includes(String(r.iso_3166_1 || '').toUpperCase()));
    const latamCert = latam?.release_dates?.find(d => d.certification && String(d.certification).trim())?.certification;
    if (latamCert) return String(latamCert).trim();

    const usOrGb = results.find(r => ["US", "GB"].includes(String(r.iso_3166_1 || '').toUpperCase()));
    const usCert = usOrGb?.release_dates?.find(d => d.certification && String(d.certification).trim())?.certification;
    if (usCert) return String(usCert).trim();

    for (const r of results) {
      const anyCert = r.release_dates?.find(d => d.certification && String(d.certification).trim())?.certification;
      if (anyCert) return String(anyCert).trim();
    }

    // Si existen estrenos o fecha pero ninguna entidad asignó certificado, en TMDB se muestra "NR"
    if (results.length > 0 || data.release_date) {
      return "NR";
    }
  } else if (data.content_ratings) {
    const results = data.content_ratings?.results || [];
    const es = results.find(r => String(r.iso_3166_1 || '').toUpperCase() === "ES");
    if (es?.rating && String(es.rating).trim()) return String(es.rating).trim();

    const latam = results.find(r => ["MX", "AR", "CO", "CL"].includes(String(r.iso_3166_1 || '').toUpperCase()));
    if (latam?.rating && String(latam.rating).trim()) return String(latam.rating).trim();

    const usOrGb = results.find(r => ["US", "GB"].includes(String(r.iso_3166_1 || '').toUpperCase()));
    if (usOrGb?.rating && String(usOrGb.rating).trim()) return String(usOrGb.rating).trim();

    for (const r of results) {
      if (r.rating && String(r.rating).trim()) return String(r.rating).trim();
    }

    if (results.length > 0 || data.first_air_date) {
      return "NR";
    }
  }
  return "";
}

export async function fetchTmdbAgeRating(type, id, signal) {
  if (!id || !getTmdbKey()) return "";
  const endpoint = type === "serie" || type === "tv" ? "tv" : "movie";
  const append = endpoint === "tv" ? "content_ratings" : "release_dates";
  try {
    const data = await request(`/${endpoint}/${id}`, { append_to_response: append }, signal);
    return parseAgeRatingFromTmdb(data, endpoint);
  } catch (_) {
    return "";
  }
}

export async function fetchTmdbFullDetails(type, id, signal) {
  const endpoint = type === "collection" ? "collection" : (type === "serie" || type === "tv" ? "tv" : "movie");
  if (endpoint === "collection") return {};
  const append = endpoint === "tv" ? "credits,external_ids,content_ratings" : "credits,external_ids,release_dates";
  try {
    const data = await request(`/${endpoint}/${id}`, { append_to_response: append }, signal);
    const crew = data.credits?.crew || [];
    const director = crew.find(c => c.job === "Director")?.name || "";
    const writer = crew.find(c => c.job === "Screenplay" || c.job === "Writer" || c.job === "Story")?.name || "";
    const cast = (data.credits?.cast || []).slice(0, 5).map(c => c.name).join(", ");
    const imdbId = data.external_ids?.imdb_id || data.imdb_id || "";
    const ageRating = parseAgeRatingFromTmdb(data, endpoint);
    const col = data.belongs_to_collection;
    const collection = col ? {
      id: col.id,
      name: col.name,
      poster: imageUrl(col.poster_path),
      backdrop: imageUrl(col.backdrop_path, "w1280"),
    } : null;
    let rating = data.vote_average != null ? Number(data.vote_average) : 0;
    let imdbRating = null;
    let tmdbRating = rating;
    let hasImdbRating = false;
    if (imdbId) {
      const imdbR = await fetchImdbRating(imdbId, endpoint, signal).catch(() => null);
      if (imdbR && Number.isFinite(imdbR) && imdbR > 0) {
        rating = imdbR;
        imdbRating = imdbR;
        hasImdbRating = true;
      }
    }
    return {
      id: data.id,
      title: data.title || data.name || "",
      name: data.name || data.title || "",
      date: data.release_date || data.first_air_date || "",
      year: (data.release_date || data.first_air_date || "").slice(0, 4),
      release_date: data.release_date || "",
      first_air_date: data.first_air_date || "",
      director,
      writer,
      cast,
      imdbId,
      ageRating,
      rating,
      imdbRating,
      tmdbRating,
      hasImdbRating,
      overview: data.overview || "",
      runtime: data.runtime || 0,
      collection,
    };

  } catch (e) {
    if (signal?.aborted || e?.name === "AbortError") return {};
    console.warn("[tmdb] Error fetching full details:", e?.message || e);
    return {};
  }
}


// opts.strict: solo acepta coincidencias de nombre (sin "primer resultado con alguna palabra").
// opts.diag: objeto donde se anota si TMDB falló (429, red…) para no confundir un error con "no existe".
async function searchTmdbCandidates(type, query, year, signal, opts = {}) {
  if (!query || !query.trim()) return null;
  const q = query.trim();
  if (/^serie\s+desconocida/i.test(q) || /^(?:serie|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|video|file|input|\d+)$/i.test(q)) {
    return null;
  }
  if (isGenreOnlyLine(q)) return null; // Un género suelto ("Acción") nunca es un título válido
  const strict = Boolean(opts.strict);
  const diag = opts.diag || null;
  const onError = (err) => {
    if (err?.name === "AbortError") throw err;
    if (diag && !diag.error) diag.error = err;
    return null;
  };

  const trySearch = async (searchQuery, searchYear) => {
    if (!searchQuery || !searchQuery.trim()) return null;
    if (diag?.error) return null; // TMDB ya falló en esta búsqueda: no insistir con más variantes
    const cleanQ = searchQuery.trim();
    const params = { query: cleanQ };
    if (searchYear && type !== "collection") {
      params[type === "tv" ? "first_air_date_year" : "year"] = String(searchYear).trim();
    }
    let res = await request(`/search/${type}`, params, signal).catch(onError);
    if (diag?.error) return null;
    if ((!res?.results || res.results.length === 0) && cleanQ.includes('½')) {
      res = await request(`/search/${type}`, { ...params, query: cleanQ.replace(/½/g, ' 1/2 ').replace(/\s+/g, ' ').trim() }, signal).catch(onError);
    }
    if ((!res?.results || res.results.length === 0) && cleanQ.includes('1/2')) {
      res = await request(`/search/${type}`, { ...params, query: cleanQ.replace(/1\/2/g, '½').trim() }, signal).catch(onError);
    }
    if ((!res?.results || res.results.length === 0) && searchYear && type !== "collection") {
      res = await request(`/search/${type}`, { query: cleanQ }, signal).catch(onError);
    }
    if (!res?.results || res.results.length === 0) {
      const unaccented = cleanQ.replace(/ñ/g, "n").replace(/Ñ/g, "N").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      if (unaccented && unaccented.toLowerCase() !== cleanQ.toLowerCase()) {
        res = await request(`/search/${type}`, { query: unaccented }, signal).catch(onError);
      }
    }
    if (!res?.results || res.results.length === 0) return null;
    const match = res.results.find(r => [r.name, r.title, r.original_name, r.original_title].some(n => n && normalize(n) === normalize(cleanQ)))
      || res.results.find(r => [r.name, r.title, r.original_name, r.original_title].some(n => n && (normalize(n).includes(normalize(cleanQ)) || normalize(cleanQ).includes(normalize(n)))));
    if (match) return match.id || null;

    if (!strict && cleanQ.length >= 3 && !/^(?:serie|video|file|\d+)$/i.test(cleanQ)) {
      const words = cleanQ.toLowerCase().split(/\s+/).filter(w => w.length >= 3);
      const first = res.results[0];
      const firstNames = [first.name, first.title, first.original_name, first.original_title].filter(Boolean).map(s => s.toLowerCase());
      const hasWordMatch = words.some(w => firstNames.some(fn => fn.includes(w)));
      if (hasWordMatch || res.results.length === 1) {
        return first.id || null;
      }
    }
    return null;
  };

  // 1. Intento original con el término extraído
  let matchId = await trySearch(q, year);
  if (matchId) return matchId;

  let currentQuery = q;
  let currentYear = year;

  // 2. Si no encuentra nada en TMDB, probar eliminando palabras que comiencen por ".@" o "@"
  const hasAt = /(?:^|\s)\.?@\S+/.test(currentQuery);
  if (hasAt) {
    const queryWithoutAt = currentQuery.replace(/(?:^|\s)\.?@\S+/g, " ").replace(/\s+/g, " ").trim();
    if (queryWithoutAt && queryWithoutAt !== currentQuery) {
      currentQuery = queryWithoutAt;
      matchId = await trySearch(currentQuery, currentYear);
      if (matchId) return matchId;
    }
  }

  // 3. Si no detecta nada, probamos a quitarle al final del nombre HD, FHD y similares
  const trailingQualityRe = /[\s._-]+(?:fhd|hd|uhd|[248]k|sd|hq|microhd|hdrip|webrip|bdrip|brrip|dvdrip|remux)\s*$/i;
  if (trailingQualityRe.test(currentQuery)) {
    const queryWithoutQuality = currentQuery.replace(trailingQualityRe, "").trim();
    if (queryWithoutQuality && queryWithoutQuality !== currentQuery) {
      matchId = await trySearch(queryWithoutQuality, currentYear);
      if (matchId) return matchId;
      matchId = await trySearch(queryWithoutQuality, null);
      if (matchId) return matchId;
      currentQuery = queryWithoutQuality;
    }
  }

  // 4. Si aún no se encuentra nada, se prueba a eliminar la última palabra si es un año (ej: 1966)
  const trailingYearMatch = currentQuery.match(/\s+((?:19\d{2}|20[0-3]\d))\s*$/);
  if (trailingYearMatch) {
    const candidateYear = trailingYearMatch[1];
    const candidateTitle = currentQuery.slice(0, trailingYearMatch.index).trim();
    if (candidateTitle.length >= 1) {
      const effectiveYear = currentYear || candidateYear;
      matchId = await trySearch(candidateTitle, effectiveYear);
      if (matchId) return matchId;
      // Probar también el título limpio sin filtrar por año
      matchId = await trySearch(candidateTitle, null);
      if (matchId) return matchId;
      currentQuery = candidateTitle;
    }
  }

  // 5. Intento final con el título actual sin restricción de año
  if (currentYear) {
    matchId = await trySearch(currentQuery, null);
    if (matchId) return matchId;
  }

  return null;
}

// Búsquedas por caption fallidas en esta sesión (evita repetirlas en cada recarga de pestaña)
const CAPTION_MISS = new Set();

async function searchByCaptions(type, title, alreadyTried, signal, opts = {}) {
  const captions = [...new Set((title.archivos || []).map(f => f.rawCaption || f.caption).filter(c => c && c.trim()))].slice(0, 5);
  if (!captions.length) return null;
  for (const caption of captions) {
    const cands = extractTitlesFromCaption(caption);
    for (const cand of cands) {
      const key = `${type}:${cand.title.toLowerCase()}:${cand.year || ""}`;
      if (CAPTION_MISS.has(key)) continue;
      if (cand.title.toLowerCase() === String(alreadyTried || "").toLowerCase() && !cand.year) continue;
      console.log(`[tmdb] Probando identificación por caption para "${title.nombre}": "${cand.title}"${cand.year ? ` (${cand.year})` : ""}`);
      const errBefore = opts.diag?.error;
      const id = await searchTmdbCandidates(type, cand.title, cand.year, signal, opts).catch((err) => { if (err?.name === "AbortError") throw err; return null; });
      if (opts.diag?.error && !errBefore) return null; // TMDB falló: no marcar como "sin resultado"
      if (id) {
        console.log(`[tmdb] ¡Identificado con éxito por caption!: "${title.nombre}" → "${cand.title}"${cand.year ? ` (${cand.year})` : ""} = ${id}`);
        return id;
      }
      CAPTION_MISS.add(key);
    }
  }
  return null;
}

export async function searchTmdbManual(input, signal) {
  let query = "";
  let type = "movie";
  let year = "";
  let directId = null;

  if (typeof input === "string") {
    query = input;
    type = (typeof arguments[1] === "string" ? arguments[1] : null) || "movie";
    year = (typeof arguments[2] === "string" ? arguments[2] : null) || "";
    directId = arguments[3] || null;
  } else if (input && typeof input === "object") {
    query = input.query || "";
    type = input.type || "movie";
    year = input.year || "";
    directId = input.directId || null;
  }

  // Si la búsqueda es un número puro o un ID/enlace directo a TMDB, tratarlo como directId
  if (!directId) {
    const rawTrimmed = String(query || "").trim();
    if (/^\d+$/.test(rawTrimmed)) {
      directId = rawTrimmed;
    } else {
      directId = parseTmdbId(rawTrimmed);
    }
  }

  const endpoint = type === "collection" ? "collection" : type === "serie" || type === "tv" ? "tv" : "movie";
  const id = parseTmdbId(directId);
  if (id) {
    const data = await request(`/${endpoint}/${id}`, {}, signal);
    const col = data.belongs_to_collection;
    const collection = col ? {
      id: col.id,
      name: col.name,
      poster: imageUrl(col.poster_path),
      backdrop: imageUrl(col.backdrop_path, "w1280"),
    } : null;
    return [{
      id: data.id,
      type: endpoint,
      name: data.name || data.title,
      overview: data.overview || "",
      date: data.first_air_date || data.release_date || "",
      poster: imageUrl(data.poster_path),
      backdrop: imageUrl(data.backdrop_path, "w1280"),
      rating: data.vote_average || 0,
      collection,
    }];
  }

  const parsed = extractTitleAndYear(query);
  const q = String(parsed.title || query || "").trim();
  const searchYear = String(year || parsed.year || "").trim();

  if (!q) return [];
  const params = { query: q };
  if (searchYear && endpoint !== "collection") {
    params[endpoint === "tv" ? "first_air_date_year" : "year"] = searchYear;
  }
  let search = await request(`/search/${endpoint}`, params, signal);
  if ((!search.results || search.results.length === 0) && searchYear && endpoint !== "collection") {
    search = await request(`/search/${endpoint}`, { query: q }, signal).catch(() => search);
  }

  // Fallback si contiene caracteres especiales o "ñ": probar búsqueda transliterada
  if (!search.results || search.results.length === 0) {
    const unaccented = q
      .replace(/ñ/g, "n").replace(/Ñ/g, "N")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (unaccented && unaccented.toLowerCase() !== q.toLowerCase()) {
      search = await request(`/search/${endpoint}`, { query: unaccented }, signal).catch(() => search);
    }
  }

  // Fallback autoidentificación: primero eliminar palabras que comiencen por "@"
  if (!search.results || search.results.length === 0) {
    if (/(?:^|\s)@\S+/.test(q)) {
      const qNoAt = q.replace(/(?:^|\s)@\S+/g, " ").replace(/\s+/g, " ").trim();
      if (qNoAt && qNoAt !== q) {
        const p2 = { query: qNoAt };
        if (searchYear && endpoint !== "collection") p2[endpoint === "tv" ? "first_air_date_year" : "year"] = searchYear;
        search = await request(`/search/${endpoint}`, p2, signal).catch(() => search);
        if ((!search.results || search.results.length === 0) && searchYear && endpoint !== "collection") {
          search = await request(`/search/${endpoint}`, { query: qNoAt }, signal).catch(() => search);
        }
      }
    }
  }

  // Si no hay "@" o no se encuentra nada: eliminar la última palabra si es un año (ej: 1966)
  if (!search.results || search.results.length === 0) {
    const candidateQ = q.replace(/(?:^|\s)@\S+/g, " ").replace(/\s+/g, " ").trim();
    const trailingYearMatch = candidateQ.match(/\s+((?:19\d{2}|20[0-3]\d))\s*$/);
    if (trailingYearMatch) {
      const candidateYear = trailingYearMatch[1];
      const qNoYear = candidateQ.slice(0, trailingYearMatch.index).trim();
      if (qNoYear.length >= 1) {
        const effectiveYear = searchYear || candidateYear;
        const p3 = { query: qNoYear };
        if (effectiveYear && endpoint !== "collection") p3[endpoint === "tv" ? "first_air_date_year" : "year"] = effectiveYear;
        search = await request(`/search/${endpoint}`, p3, signal).catch(() => search);
        if ((!search.results || search.results.length === 0) && effectiveYear && endpoint !== "collection") {
          search = await request(`/search/${endpoint}`, { query: qNoYear }, signal).catch(() => search);
        }
      }
    }
  }

  return (search.results || []).slice(0, 10).map(r => ({
    id: r.id,
    type: endpoint,
    name: r.name || r.title,
    overview: r.overview || "",
    date: r.first_air_date || r.release_date || "",
    poster: imageUrl(r.poster_path),
    backdrop: imageUrl(r.backdrop_path, "w1280"),
    rating: r.vote_average || 0,
  }));
}

async function enrichSaga(title, { signal } = {}) {
  const ov = getOverride(title.id);
  if (ov) { title.metadata = ov; title.tmdbId = ov.id; return ov; }
  const byTmdb = title.tmdbId ? getOverrideByTmdbId(title.tmdbId) : null;
  if (byTmdb) { title.metadata = byTmdb; title.tmdbId = byTmdb.id; return byTmdb; }
  const manual = await kv.get(`manual_tmdb:${title.id}`).catch(() => null);
  if (manual) { title.metadata = manual; title.tmdbId = manual.id; return manual; }

  const directId = parseTmdbId(title.tmdbId || title.archivos.find(f => f.tmdbId)?.tmdbId);
  const query = cleanSearchName(title.nombre);
  const cacheKey = `tmdb_v2:collection:${directId || query.toLowerCase()}`;
  const cached = await kv.get(cacheKey).catch(() => null);
  if (cached && !cached.poster && cached.id && getTmdbKey()) {
    try {
      const imgs = await fetchTmdbImages("collection", cached.id, signal);
      if (imgs?.poster?.[0]?.url) {
        cached.poster = imgs.poster[0].url;
        await kv.set(cacheKey, cached).catch(() => {});
      }
    } catch (_) {}
  }
  if (cached && (cached.poster || (cached.tmdbEnriched && !getTmdbKey()))) { title.metadata = cached; return cached; }
  if (!getTmdbKey()) return null;
  let data;
  if (directId) data = await request(`/collection/${directId}`, {}, signal);
  else {
    const matchId = await searchTmdbCandidates("collection", query, null, signal);
    if (!matchId) return null;
    data = await request(`/collection/${matchId}`, {}, signal);
  }
  const metadata = {
    id: data.id, type: "collection", name: data.name || title.nombre,
    overview: data.overview || "", poster: imageUrl(data.poster_path),
    backdrop: imageUrl(data.backdrop_path, "w1280"),
    tmdbEnriched: true,
  };
  await kv.set(cacheKey, metadata).catch(error => console.warn("[tmdb] Caché no disponible", error));
  title.metadata = metadata;
  if (metadata.id) title.tmdbId = metadata.id;
  if (metadata.name && (title.isUnknownSeries || !title.nombre || /^serie\s+desconocida/i.test(title.nombre))) {
    title.nombre = metadata.name;
    title.isUnknownSeries = false;
  }
  return metadata;
}

// Nombres con los que se puede comparar una identificación: búsqueda, nombre de la ficha y títulos del caption.
function titleNameCandidates(title, query) {
  const names = [query, title?.nombre];
  for (const f of (title?.archivos || []).slice(0, 5)) {
    const fileTitle = extractTitleAndYear(f.captionFileName || f.fileName || f.label || "").title;
    if (fileTitle && !/^(?:video|file|document|input|stream)?[_\s]?\d+$/i.test(fileTitle)) names.push(fileTitle);
    for (const c of extractTitlesFromCaption(f.rawCaption || f.caption || "")) names.push(c.title);
  }
  return [...new Set(names.filter(Boolean))];
}

// ¿Algún archivo del título tiene número de episodio real?
function titleHasEpisodeFiles(title) {
  return (title?.archivos || []).some(f => f && f.mediaType !== 'movie' && !f.identifiedAsMovie && (
    Number(f.episode) > 0 || f.captionEpisodeOverride || f.seriesMove ||
    parseEpisode(f.captionFileName || f.fileName || f.label || '')?.episode > 0
  ));
}

/**
 * Identificación automática sin sentido para este título (las manuales nunca pasan por aquí):
 * - el nombre TMDB es solo un género ("Drama", "Accion", "Comedia"…), o
 * - es una SERIE, ningún archivo tiene episodio y el nombre no se parece a nada del archivo/caption.
 */
function isImplausibleForTitle(meta, title, query) {
  if (!meta || typeof meta !== 'object') return false;
  const name = meta.name || meta.title || '';
  if (name && isGenreOnlyLine(name)) return true;
  const isTv = meta.type === 'tv' || identifiedMediaKind(meta) === 'tv';
  if (!isTv || titleHasEpisodeFiles(title)) return false;
  return !metadataMatchesNames(meta, titleNameCandidates(title, query));
}

export async function enrichTitle(title, { signal } = {}) {
  if (!["pelicula", "serie"].includes(title?.tipo)) return null;
  if (title.isUnknownSeries || /^serie\s+desconocida/i.test(title.nombre || '') || /^(?:serie|desconocida|unknown|sin secci[oó]n|\(sin secci[oó]n\)|\d+)$/i.test((title.nombre || '').trim())) {
    const ov = getOverride(title.id);
    if (!ov) return null;
  }
  const ov = getOverride(title.id);
  if (ov) {
    if (ov.id && !ov.ageRating && getTmdbKey()) {
      fetchTmdbAgeRating(title.tipo === "serie" ? "tv" : "movie", ov.id, signal).then(rating => {
        if (rating) {
          ov.ageRating = rating;
          setOverride(title.id, ov).catch(() => {});
        }
      }).catch(() => {});
    }
    if (title.tipo === "pelicula" && ov.id && ov.collection === undefined && getTmdbKey()) {
      fetchTmdbFullDetails("movie", ov.id, signal).then(full => {
        if (full?.collection !== undefined) {
          ov.collection = full.collection;
          if (full?.ageRating && !ov.ageRating) ov.ageRating = full.ageRating;
          setOverride(title.id, ov).catch(() => {});
        }
      }).catch(() => {});
    }
    const ovImdbId = ov.imdbId || title.imdbId;
    if (ovImdbId && !ov.hasImdbRating) {
      fetchImdbRating(ovImdbId, title.tipo === "serie" ? "tv" : "movie", signal).then(r => {
        if (r && Number.isFinite(r) && r > 0) {
          if (!ov.tmdbRating && ov.rating && ov.rating !== r) ov.tmdbRating = ov.rating;
          ov.imdbId = ovImdbId;
          ov.rating = r;
          ov.imdbRating = r;
          ov.hasImdbRating = true;
          setOverride(title.id, ov).catch(() => {});
        }
      }).catch(() => {});
    }
    title.metadata = ov; title.tmdbId = ov.id; return ov;
  }
  // Reenvío u otro mensaje: mismo TMDB en caption o ya conocido
  const byTmdb = title.tmdbId ? getOverrideByTmdbId(title.tmdbId) : null;
  if (byTmdb) {
    if (byTmdb.id && !byTmdb.ageRating && getTmdbKey()) {
      fetchTmdbAgeRating(title.tipo === "serie" ? "tv" : "movie", byTmdb.id, signal).then(rating => {
        if (rating) {
          byTmdb.ageRating = rating;
          setOverride(title.id, byTmdb).catch(() => {});
        }
      }).catch(() => {});
    }
    if (title.tipo === "pelicula" && byTmdb.id && byTmdb.collection === undefined && getTmdbKey()) {
      fetchTmdbFullDetails("movie", byTmdb.id, signal).then(full => {
        if (full?.collection !== undefined) {
          byTmdb.collection = full.collection;
          if (full?.ageRating && !byTmdb.ageRating) byTmdb.ageRating = full.ageRating;
          setOverride(title.id, byTmdb).catch(() => {});
        }
      }).catch(() => {});
    }
    title.metadata = byTmdb; title.tmdbId = byTmdb.id; return byTmdb;
  }
  const manual = await kv.get(`manual_tmdb:${title.id}`).catch(() => null);
  if (manual) {
    if (manual.id && !manual.ageRating && getTmdbKey()) {
      fetchTmdbAgeRating(title.tipo === "serie" ? "tv" : "movie", manual.id, signal).then(rating => {
        if (rating) {
          manual.ageRating = rating;
          setManualMetadata(title, manual).catch(() => {});
        }
      }).catch(() => {});
    }
    if (title.tipo === "pelicula" && manual.id && manual.collection === undefined && getTmdbKey()) {
      fetchTmdbFullDetails("movie", manual.id, signal).then(full => {
        if (full?.collection !== undefined) {
          manual.collection = full.collection;
          if (full?.ageRating && !manual.ageRating) manual.ageRating = full.ageRating;
          setManualMetadata(title, manual).catch(() => {});
        }
      }).catch(() => {});
    }
    title.metadata = manual; title.tmdbId = manual.id; return manual;
  }

  if (title.isSaga) return enrichSaga(title, { signal });
  // Tipo ya identificado (caption "Tipo:" o metadatos previos): manda sobre cualquier heurística de nombre
  const filesKind = Array.isArray(title.archivos) && title.archivos.length > 0
    ? (title.archivos.every(f => f.mediaType === 'movie') ? 'movie' : (title.archivos.every(f => f.mediaType === 'tv') ? 'tv' : null))
    : null;
  const knownKind = filesKind || (title.metadata && !title.metadata.fromCaption ? identifiedMediaKind(title.metadata) : null);
  if (knownKind === 'movie') {
    title.tipo = "pelicula";
  } else if (knownKind === 'tv') {
    title.tipo = "serie";
  } else {
    // OJO: la temporada sola NO cuenta. El agrupador pone temporada 1 por defecto a todos los
    // archivos sin episodio (también a las películas), y eso convertía cualquier película sin
    // identificar en "serie" → se buscaba en TMDB como serie y salían "Drama", "Comedia"…
    const hasSeriesFiles = title.archivos && title.archivos.some(f => f.mediaType !== 'movie' && !f.identifiedAsMovie && (
      Number(f.episode) > 0 ||
      f.captionEpisodeOverride ||
      parseEpisode(f.captionFileName || f.fileName || f.label)?.season > 0 ||
      parseEpisode(f.captionFileName || f.fileName || f.label)?.episode > 0
    ));
    if (hasSeriesFiles && title.tipo !== "serie") {
      title.tipo = "serie";
    }
  }
  const originalTipo = title.tipo;
  let type = title.tipo === "serie" ? "tv" : "movie";
  const directId = parseTmdbId(title.tmdbId || title.archivos?.find(f => f.tmdbId)?.tmdbId);
  const parsed = extractTitleAndYear(title.nombre);
  const query = parsed.title;
  // Priorizar siempre el año explícito entre paréntesis extraído inicialmente en yearHint
  const year = title.yearHint || parsed.year;
  const cacheKey = `tmdb_v2:${type}:${directId || `${query.toLowerCase()}:${year || ""}`}`;
  let cached = await kv.get(cacheKey).catch(() => null);
  // Identificación cruzada absurda guardada en caché (película → serie sin parecido de nombre, p. ej.
  // "Jurassic World. El renacer" → serie "Accion"): se descarta y se vuelve a buscar.
  if (cached && !directId && isImplausibleForTitle(cached, title, query)) {
    console.warn(`[tmdb] Descartada identificación en caché sin sentido: "${title.nombre}" → "${cached.name || cached.title}" (${cached.type} ${cached.id})`);
    kv.del?.(cacheKey)?.catch?.(() => {});
    cached = null;
  }
  if (cached && !directId && cached.type && cached.type !== type && !metadataMatchesNames(cached, titleNameCandidates(title, query))) {
    console.warn(`[tmdb] Descartada identificación en caché sin relación: "${title.nombre}" → "${cached.name || cached.title}" (${cached.type} ${cached.id})`);
    kv.del?.(cacheKey)?.catch?.(() => {});
    cached = null;
  }
  if (cached && (cached.poster || cached.tmdbEnriched)) {
    if (cached.id && !cached.poster && getTmdbKey()) {
      try {
        const full = await fetchTmdbFullDetails(type, cached.id, signal);
        if (full?.poster) {
          cached.poster = full.poster;
          if (full.backdrop && !cached.backdrop) cached.backdrop = full.backdrop;
          await kv.set(cacheKey, cached).catch(() => {});
        }
      } catch (_) {}
    }
    if (type === "movie" && cached.id && cached.collection === undefined && getTmdbKey()) {
      try {
        const full = await fetchTmdbFullDetails("movie", cached.id, signal);
        cached.collection = full?.collection || null;
        if (full?.ageRating && !cached.ageRating) {
          cached.ageRating = full.ageRating;
        }
        await kv.set(cacheKey, cached).catch(() => {});
      } catch (_) {}
    } else if (cached.id && !cached.ageRating && getTmdbKey()) {
      fetchTmdbAgeRating(type, cached.id, signal).then(rating => {
        if (rating) {
          cached.ageRating = rating;
          title.metadata = cached;
          kv.set(cacheKey, cached).catch(() => {});
        }
      }).catch(() => {});
    }

    // Asegurar puntuación de IMDb en segundo plano para no bloquear la biblioteca
    const effectiveImdbId = cached.imdbId || title.imdbId;
    if (effectiveImdbId && !cached.hasImdbRating) {
      fetchImdbRating(effectiveImdbId, type, signal).then(r => {
        if (r && Number.isFinite(r) && r > 0) {
          if (!cached.tmdbRating && cached.rating && cached.rating !== r) cached.tmdbRating = cached.rating;
          cached.imdbId = effectiveImdbId;
          cached.rating = r;
          cached.imdbRating = r;
          cached.hasImdbRating = true;
          kv.set(cacheKey, cached).catch(() => {});
        }
      }).catch(() => {});
    } else if (!cached.hasImdbRating && cached.id && getTmdbKey()) {
      fetchExternalIds(type, cached.id, signal).then(async ext => {
        const iId = ext?.imdb_id;
        if (iId) {
          cached.imdbId = iId;
          const r = await fetchImdbRating(iId, type, signal).catch(() => null);
          if (r && Number.isFinite(r) && r > 0) {
            if (!cached.tmdbRating && cached.rating && cached.rating !== r) cached.tmdbRating = cached.rating;
            cached.rating = r;
            cached.imdbRating = r;
            cached.hasImdbRating = true;
          }
          kv.set(cacheKey, cached).catch(() => {});
        }
      }).catch(() => {});
    }

    title.metadata = cached;
    return cached;
  }
  if (!getTmdbKey()) return null;
  let id = directId;
  const diag = {};
  const tmdbFailed = () => {
    if (!diag.error) return false;
    console.warn(`[tmdb] Búsqueda interrumpida para "${title.nombre}" (${diag.error?.message || diag.error}). Se reintentará más tarde sin usar respaldos.`);
    return true;
  };
  if (!id) {
    id = await searchTmdbCandidates(type, query, year, signal, { diag });
    if (!id && tmdbFailed()) return null;
  }
  if (!id) {
    // Respaldo: probar con el caption de los mensajes (p. ej. "Taxi Driver (1976) Drama | Crimen…")
    id = await searchByCaptions(type, title, query, signal, { diag });
    if (!id && tmdbFailed()) return null;
  }
  if (!id) {
    // Búsqueda cruzada (serie <-> película) por si el tipo fue categorizado al revés.
    // Solo se acepta si el nombre coincide de verdad (modo estricto): evita que una película acabe
    // agrupada dentro de una serie cualquiera.
    const altType = type === "tv" ? "movie" : "tv";
    id = await searchTmdbCandidates(altType, query, year, signal, { diag, strict: true });
    if (!id && !tmdbFailed()) id = await searchByCaptions(altType, title, query, signal, { diag, strict: true });
    if (!id && tmdbFailed()) return null;
    if (id) {
      type = altType;
      title.tipo = altType === "tv" ? "serie" : "pelicula";
    }
  }
  if (!id) {
    console.log(`[tmdb] Sin identificar: "${title.nombre}" (búsqueda "${query}"${year ? ` ${year}` : ""})`);
    return null;
  }
  let data = null;
  const append = type === "tv" ? "content_ratings,external_ids,credits" : "release_dates,external_ids,credits";
  try {
    data = await request(`/${type}/${id}`, { append_to_response: append }, signal);
  } catch (err) {
    if (String(err?.message || err).includes('404')) {
      const altType = type === "tv" ? "movie" : "tv";
      const altAppend = altType === "tv" ? "content_ratings,external_ids,credits" : "release_dates,external_ids,credits";
      try {
        data = await request(`/${altType}/${id}`, { append_to_response: altAppend }, signal);
        type = altType;
        title.tipo = altType === "tv" ? "serie" : "pelicula";
      } catch (_) {}
    }
  }

  if (!data) {
    if (title.metadata && !title.metadata.fromCaption && (title.metadata.poster || title.metadata.tmdbEnriched)) {
      return title.metadata;
    }
    return null;
  }

  const ageRating = parseAgeRatingFromTmdb(data, type);
  const imdbId = data.external_ids?.imdb_id || data.imdb_id || "";
  const col = data.belongs_to_collection;
  const collection = col ? {
    id: col.id,
    name: col.name,
    poster: imageUrl(col.poster_path),
    backdrop: imageUrl(col.backdrop_path, "w1280"),
  } : null;

  let rating = data.vote_average != null ? Number(data.vote_average) : 0;
  let imdbRating = null;
  let tmdbRating = rating;
  let hasImdbRating = false;
  if (imdbId) {
    try {
      const imdbR = await fetchImdbRating(imdbId, type, signal);
      if (imdbR && Number.isFinite(imdbR) && imdbR > 0) {
        rating = imdbR;
        imdbRating = imdbR;
        hasImdbRating = true;
      }
    } catch (_) {}
  }

  const crew = data.credits?.crew || [];
  const director = crew.find(c => c.job === "Director")?.name || data.created_by?.map(c => c.name).join(", ") || title.metadata?.director || "";
  const writer = crew.find(c => c.job === "Screenplay" || c.job === "Writer" || c.job === "Story")?.name || title.metadata?.writer || "";
  const cast = (data.credits?.cast || []).slice(0, 5).map(c => c.name).join(", ") || title.metadata?.cast || "";

  let posterUrl = imageUrl(data.poster_path) || title.metadata?.poster || "";
  let backdropUrl = imageUrl(data.backdrop_path, "w1280") || title.metadata?.backdrop || "";
  if (!posterUrl && id) {
    try {
      const imgs = await fetchTmdbImages(type, id, signal);
      if (imgs?.poster?.[0]?.url) {
        posterUrl = imgs.poster[0].url;
      }
      if (!backdropUrl && imgs?.backdrop?.[0]?.url) {
        backdropUrl = imgs.backdrop[0].url;
      }
    } catch (_) {}
  }

  const metadata = {
    id: data.id,
    type,
    name: data.name || data.title || title.metadata?.name || title.nombre,
    title: data.title || data.name || title.metadata?.title || title.nombre,
    overview: data.overview || title.metadata?.overview || "",
    director,
    writer,
    cast,
    rating,
    imdbRating,
    tmdbRating,
    imdbId,
    hasImdbRating,
    date: data.first_air_date || data.release_date || title.metadata?.date || "",
    last_air_date: data.last_air_date || "",
    poster: posterUrl,
    backdrop: backdropUrl,
    collection,
    ageRating,
    tmdbEnriched: true,
  };
  if (!directId && isImplausibleForTitle(metadata, title, query)) {
    console.warn(`[tmdb] Identificación rechazada (no corresponde al archivo): "${title.nombre}" → "${metadata.name}" (${type} ${metadata.id})`);
    if (originalTipo && title.tipo !== originalTipo) title.tipo = originalTipo;
    return null;
  }
  await kv.set(cacheKey, metadata).catch(error => console.warn("[tmdb] Caché no disponible", error));
  title.metadata = metadata;
  if (metadata.id) title.tmdbId = metadata.id;
  if (metadata.name && (title.isUnknownSeries || !title.nombre || /^serie\s+desconocida/i.test(title.nombre))) {
    title.nombre = metadata.name;
    title.isUnknownSeries = false;
  }
  return metadata;
}

export async function enrichTitles(titles, { signal, onUpdate, onProgress } = {}) {
  let done = 0;
  let index = 0;
  const total = titles.length;
  await Promise.all(Array.from({ length: Math.min(4, titles.length) }, async () => {
    while (index < titles.length && !signal?.aborted) {
      const title = titles[index++];
      try {
        if (await enrichTitle(title, { signal })) onUpdate?.(title);
        // Cada película dentro de una saga obtiene metadatos propios con clave individual para respetar overrides
        if (title.isSaga && Array.isArray(title.archivos)) {
          for (const file of title.archivos) {
            if (signal?.aborted) break;
            const parsedFilm = extractTitleAndYear(file.captionFileName || file.fileName || file.label);
            const fileKey = file.key || `${title.channel?.id || title.id}:${file.messageId}`;
            const film = {
              id: fileKey,
              tipo: "pelicula",
              nombre: parsedFilm.title || file.label,
              tmdbId: file.tmdbId,
              yearHint: parsedFilm.year || file.yearHint,
              archivos: [file],
            };
            try {
              const metadata = await enrichTitle(film, { signal });
              if (metadata) {
                file.metadata = metadata;
                file.tmdbId = metadata.id;
                if (metadata.name) file.sagaName = metadata.name;
                onUpdate?.(title);
              }
            } catch (error) {
              if (error.name !== "AbortError") console.warn("[tmdb saga film]", error.message);
            }
          }
        }
        // Enriquecer episodios de series con nombres y sinopsis oficiales de TMDB
        if (title.tipo === "serie" && (title.metadata?.id || title.tmdbId) && Array.isArray(title.archivos)) {
          const sNums = [...new Set(title.archivos.map(f => Number(f.season) || 1))];
          for (const sNum of sNums) {
            if (signal?.aborted) break;
            try {
              const epList = await fetchSeasonEpisodes(title.metadata?.id || title.tmdbId, sNum, signal);
              if (Array.isArray(epList) && epList.length > 0) {
                let anyUpdated = false;
                for (const f of title.archivos) {
                  const s = Number(f.season) || 1;
                  if (s === sNum) {
                    const ep = epList.find(e => e.episode_number === f.episode);
                    if (ep) {
                      const isGenName = isGenericEpisodeTitle(f.metadata?.name) || (title.metadata?.name && f.metadata?.name && f.metadata.name.trim().toLowerCase() === title.metadata.name.trim().toLowerCase());
                      const epName = ep.name || (!isGenName ? f.metadata?.name : "") || (!isGenericEpisodeTitle(f.episodeTitle) ? f.episodeTitle : "");
                      const cleanedCurrentOverview = (f.metadata?.overview && !isSeriesSynopsis(f.metadata.overview, title.metadata?.overview)) ? f.metadata.overview : ((f.synopsis && !isSeriesSynopsis(f.synopsis, title.metadata?.overview)) ? f.synopsis : "");
                      const epOverview = ep.overview || cleanedCurrentOverview || "";
                      f.metadata = {
                        ...(f.metadata || {}),
                        name: epName,
                        overview: epOverview,
                        air_date: ep.air_date || f.metadata?.air_date,
                        still_path: ep.still_path || f.metadata?.still_path,
                      };
                      if (epName) f.episodeTitle = epName;
                      f.synopsis = epOverview;
                      anyUpdated = true;
                    }
                  }
                }
                if (anyUpdated) onUpdate?.(title);
              }
            } catch (_) {}
          }
        }
      } catch (error) { if (error.name !== "AbortError") console.warn("[tmdb]", error.message); }
      finally {
        done++;
        onProgress?.(done, total);
      }
    }
  }));
}

const seasonCache = new Map();

export async function fetchSeasonEpisodes(tvId, seasonNumber = 1, signal) {
  if (!tvId) return [];
  const sNum = Math.max(0, Number(seasonNumber) || 1);
  const key = `${tvId}_s${sNum}`;
  if (seasonCache.has(key)) return seasonCache.get(key);
  try {
    const dataEs = await request(`/tv/${tvId}/season/${sNum}`, { language: "es-ES" }, signal);
    let list = Array.isArray(dataEs?.episodes) ? dataEs.episodes : [];

    const isGen = (name, epNum) => {
      if (!name) return true;
      const t = String(name).trim();
      return /^(?:episodio|cap[ií]tulo|ep|episode|chapter)\s*\d*$/i.test(t) || t === `Episode ${epNum}`;
    };

    let hasMissingData = list.length === 0 || list.some(ep => isGen(ep.name, ep.episode_number) || !ep.overview);

    // 1. Si faltan datos en español en TMDB, intentar obtenerlos de TheTVDB en castellano ('spa')
    if (hasMissingData && isTvdbConfigured()) {
      try {
        const ext = await fetchTvExternalIds(tvId, signal);
        const tvdbId = ext?.tvdb_id;
        if (tvdbId) {
          const tvdbEps = await fetchTvdbSeasonEpisodes(tvdbId, sNum, 'spa', signal);
          if (Array.isArray(tvdbEps) && tvdbEps.length > 0) {
            if (list.length === 0) {
              list = tvdbEps;
            } else {
              list = list.map(ep => {
                const tvdbEp = tvdbEps.find(e => e.episode_number === ep.episode_number);
                if (!tvdbEp) return ep;
                const useTvdbName = isGen(ep.name, ep.episode_number) && tvdbEp.name && !isGen(tvdbEp.name, tvdbEp.episode_number);
                const useTvdbOverview = !ep.overview && !!tvdbEp.overview;
                const useTvdbStill = !ep.still_path && !!tvdbEp.still_path;
                return {
                  ...ep,
                  name: useTvdbName ? tvdbEp.name : (ep.name || tvdbEp.name || ""),
                  overview: useTvdbOverview ? tvdbEp.overview : (ep.overview || ""),
                  still_path: useTvdbStill ? tvdbEp.still_path : (ep.still_path || null),
                };
              });
            }
            hasMissingData = list.some(ep => isGen(ep.name, ep.episode_number) || !ep.overview);
          }
        }
      } catch (err) {
        if (err.name !== "AbortError") console.warn("[TheTVDB fallback]", err.message || err);
      }
    }

    // 2. Si todavía falta algún dato tras TMDB y TheTVDB en español, recurrir al inglés
    if (hasMissingData) {
      try {
        const dataEn = await request(`/tv/${tvId}/season/${sNum}`, { language: "en-US" }, signal);
        const listEn = Array.isArray(dataEn?.episodes) ? dataEn.episodes : [];

        if (list.length === 0) {
          list = listEn;
        } else if (listEn.length > 0) {
          list = list.map(ep => {
            const epEn = listEn.find(e => e.episode_number === ep.episode_number);
            if (!epEn) return ep;
            const useEnName = isGen(ep.name, ep.episode_number) && epEn.name && !isGen(epEn.name, epEn.episode_number);
            const useEnOverview = !ep.overview && !!epEn.overview;
            return {
              ...ep,
              name: useEnName ? epEn.name : (ep.name || epEn.name || ""),
              overview: useEnOverview ? epEn.overview : (ep.overview || ""),
            };
          });
        }
      } catch (_) {}
    }

    seasonCache.set(key, list);
    return list;
  } catch (e) {
    return [];
  }
}
