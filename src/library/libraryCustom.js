// src/library/libraryCustom.js
// Personalización de la biblioteca, igual en todos los equipos y perfiles de la cuenta:
//  - Nombre que se muestra de una película, serie o colección (sin tocar TMDB ni el archivo).
//  - Colecciones propias: cualquier película o serie, y una misma puede estar en varias a la vez
//    (además de en su colección de TMDB, si tiene).
//
// Se guarda dentro de las identificaciones manuales sincronizadas (metadata_overrides_….json), con
// claves que empiezan por «lib:» y que ningún título usa:
//   lib:name:<clave del título>  → { libKind: 'name', name }
//   lib:ccol:<id>                → { libKind: 'ccol', name, members: [{ k, alt, n }], posterKey }
// Así viajan por el mismo canal, se fusionan por fecha y los borrados dejan marca como el resto.
//
// Clave del título: «tmdb:movie:<id>», «tmdb:tv:<id>» o «tmdb:collection:<id>» si está identificado
// (no cambia aunque el archivo se mueva o haya varias versiones) y «id:<id del título>» si no lo está.
// Las colecciones propias guardan las dos, para no perder la película cuando se identifica después.
//
// El nombre se aplica sobre los metadatos en memoria (metadata.name) recordando el original en
// metadata._origName; al quitarlo se restaura. applyLibraryCustomizations() se llama al final de
// attachAutoCollections(), que es por donde pasan todas las reconstrucciones de la biblioteca.
import { getOverride, setOverride, removeOverride, listOverrideEntries } from '../metadata/overrides.js';

const NAME_PREFIX = 'lib:name:';
const COL_PREFIX = 'lib:ccol:';
export const CUSTOM_COLLECTION_PREFIX = 'ccol_';

/** Nombre del título por fichero (para la lista de películas dentro de una saga). */
let fileNames = new Map();

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

function tmdbKind(t) {
  const m = t?.metadata || {};
  if (t?.isSaga || m.type === 'collection' || m.tipo === 'collection') return 'collection';
  if (t?.tipo === 'serie' || m.type === 'tv' || m.media_type === 'tv') return 'tv';
  if (t?.tipo === 'pelicula' || t?.tipo === 'documental' || m.type === 'movie') return 'movie';
  return null;
}

/** Claves del título: la principal (TMDB si se puede) y la de su id, por si aún no está identificado. */
export function titleKeys(t) {
  if (!t) return { key: '', alt: '' };
  if (t.isCustomCollection) return { key: `ccol:${t.customCollectionId}`, alt: '' };
  const alt = t.id != null ? `id:${t.id}` : '';
  const m = t.metadata;
  const kind = tmdbKind(t);
  const id = m && !m._customOnly ? (m.id ?? null) : null;
  const key = kind && id != null && id !== '' ? `tmdb:${kind}:${id}` : alt;
  return { key, alt: key === alt ? '' : alt };
}

/** Nombre original (el de TMDB o el del canal/archivo), sin el personalizado. */
export function originalTitleName(t) {
  const m = t?.metadata;
  if (m?._customName != null) return m._origName || t?.nombre || '';
  return m?.name || m?.title || t?.nombre || '';
}

export function shownTitleName(t) {
  return t?.metadata?.name || t?.metadata?.title || t?.nombre || '';
}

// ─────────────── Nombres ───────────────

export function getCustomName(t) {
  if (t?.isCustomCollection) return '';
  const { key, alt } = titleKeys(t);
  const ov = (key && getOverride(NAME_PREFIX + key)) || (alt && getOverride(NAME_PREFIX + alt));
  return ov?.libKind === 'name' && clean(ov.name) ? clean(ov.name) : '';
}

/** Guarda (o, con nombre vacío o igual al original, quita) el nombre que se muestra del título. */
export async function setCustomName(t, name) {
  if (!t) throw new Error('No hay título');
  if (t.isCustomCollection) return renameCustomCollection(t.customCollectionId, name);
  const { key, alt } = titleKeys(t);
  if (!key) throw new Error('Este título no se puede renombrar');
  const value = clean(name);
  const original = clean(originalTitleName(t));
  if (!value || value === original) {
    if (getOverride(NAME_PREFIX + key)) await removeOverride(NAME_PREFIX + key);
    if (alt && getOverride(NAME_PREFIX + alt)) await removeOverride(NAME_PREFIX + alt);
  } else {
    await setOverride(NAME_PREFIX + key, { libKind: 'name', name: value.slice(0, 200) });
    // Una sola entrada por título: la de su id sobra cuando ya está identificado
    if (alt && getOverride(NAME_PREFIX + alt)) await removeOverride(NAME_PREFIX + alt);
  }
  applyNameTo(t);
}

/** Pone o retira el nombre personalizado en los metadatos en memoria del título. */
function applyNameTo(t) {
  if (!t || t.isCustomCollection) return;
  const want = getCustomName(t);
  let m = t.metadata;
  if (m && m._customName != null && m._customName !== want) {
    if (m._customOnly) {
      delete t.metadata;
      m = null;
    } else {
      const restored = { ...m, name: m._origName || m.name };
      delete restored._customName;
      delete restored._origName;
      t.metadata = restored;
      m = restored;
    }
  }
  if (!want || m?._customName === want) return;
  t.metadata = m
    ? { ...m, name: want, _customName: want, _origName: m.name || m.title || t.nombre || '' }
    : { name: want, _customName: want, _origName: t.nombre || '', _customOnly: true };
}

/** Quita los campos del nombre personalizado (para no guardarlos en una identificación manual). */
export function stripCustomName(meta) {
  if (!meta || meta._customName == null) return meta;
  if (meta._customOnly) return null;
  const out = { ...meta, name: meta._origName || meta.name };
  delete out._customName;
  delete out._origName;
  return out;
}

export function customNameForFile(fileKey) {
  return fileKey != null ? fileNames.get(String(fileKey)) || '' : '';
}

// ─────────────── Colecciones propias ───────────────

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Colecciones propias guardadas: [{ id, name, members, posterKey }], por nombre. */
export function listCustomCollections() {
  return listOverrideEntries(COL_PREFIX)
    .filter(([, v]) => v?.libKind === 'ccol' && clean(v.name))
    .map(([k, v]) => ({
      id: k.slice(COL_PREFIX.length),
      name: clean(v.name),
      members: Array.isArray(v.members) ? v.members.filter(x => x && x.k) : [],
      posterKey: v.posterKey || '',
      createdAt: v.createdAt || 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base', numeric: true }));
}

export function getCustomCollection(id) {
  const v = getOverride(COL_PREFIX + id);
  if (!v || v.libKind !== 'ccol') return null;
  return { id: String(id), name: clean(v.name), members: Array.isArray(v.members) ? v.members.filter(x => x && x.k) : [], posterKey: v.posterKey || '', createdAt: v.createdAt || 0 };
}

async function saveCollection(col) {
  await setOverride(COL_PREFIX + col.id, {
    libKind: 'ccol',
    name: clean(col.name).slice(0, 200),
    members: col.members.map(m => ({ k: m.k, ...(m.alt ? { alt: m.alt } : {}), ...(m.n ? { n: String(m.n).slice(0, 200) } : {}) })),
    posterKey: col.posterKey || '',
    createdAt: col.createdAt || Date.now(),
  });
}

const memberMatches = (member, keys) => {
  const set = new Set([keys.key, keys.alt].filter(Boolean));
  return set.has(member.k) || (member.alt && set.has(member.alt));
};

export function isInCustomCollection(col, t) {
  const keys = titleKeys(t);
  return Boolean(col?.members?.some(m => memberMatches(m, keys)));
}

/** Colecciones propias en las que está el título. */
export function collectionsOfTitle(t) {
  return listCustomCollections().filter(c => isInCustomCollection(c, t));
}

export async function createCustomCollection(name, firstTitle = null) {
  const value = clean(name);
  if (!value) throw new Error('Escribe un nombre para la colección');
  if (listCustomCollections().some(c => c.name.toLowerCase() === value.toLowerCase())) {
    throw new Error(`Ya tienes una colección llamada «${value}»`);
  }
  const col = { id: newId(), name: value, members: [], posterKey: '', createdAt: Date.now() };
  if (firstTitle) col.members.push(memberOf(firstTitle));
  await saveCollection(col);
  return col;
}

function memberOf(t) {
  const { key, alt } = titleKeys(t);
  return { k: key, alt, n: originalTitleName(t) };
}

export function canJoinCustomCollection(t) {
  return Boolean(t && !t.isSaga && !t.isVirtualSaga && !t.isCustomCollection && (t.tipo === 'pelicula' || t.tipo === 'serie' || t.tipo === 'documental'));
}

export async function addToCustomCollection(id, t) {
  const col = getCustomCollection(id);
  if (!col) throw new Error('La colección ya no existe');
  if (!canJoinCustomCollection(t)) throw new Error('Solo se pueden añadir películas y series');
  if (isInCustomCollection(col, t)) return col;
  col.members.push(memberOf(t));
  await saveCollection(col);
  return col;
}

export async function removeFromCustomCollection(id, t) {
  const col = getCustomCollection(id);
  if (!col) return null;
  const keys = titleKeys(t);
  const before = col.members.length;
  col.members = col.members.filter(m => !memberMatches(m, keys));
  if (col.posterKey && [keys.key, keys.alt].includes(col.posterKey)) col.posterKey = '';
  if (col.members.length !== before) await saveCollection(col);
  return col;
}

/** Quita un miembro por su clave guardada (aunque el título ya no esté en la biblioteca). */
export async function removeMemberByKey(id, k) {
  const col = getCustomCollection(id);
  if (!col) return null;
  col.members = col.members.filter(m => m.k !== k);
  if (col.posterKey === k) col.posterKey = '';
  await saveCollection(col);
  return col;
}

export async function moveCollectionMember(id, k, dir) {
  const col = getCustomCollection(id);
  if (!col) return null;
  const i = col.members.findIndex(m => m.k === k);
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= col.members.length) return col;
  [col.members[i], col.members[j]] = [col.members[j], col.members[i]];
  await saveCollection(col);
  return col;
}

export async function setCollectionPoster(id, k) {
  const col = getCustomCollection(id);
  if (!col) return null;
  col.posterKey = k || '';
  await saveCollection(col);
  return col;
}

export async function renameCustomCollection(id, name) {
  const col = getCustomCollection(id);
  if (!col) throw new Error('La colección ya no existe');
  const value = clean(name);
  if (!value) throw new Error('El nombre no puede quedar vacío');
  if (listCustomCollections().some(c => c.id !== col.id && c.name.toLowerCase() === value.toLowerCase())) {
    throw new Error(`Ya tienes una colección llamada «${value}»`);
  }
  col.name = value;
  await saveCollection(col);
  return col;
}

export async function deleteCustomCollection(id) {
  await removeOverride(COL_PREFIX + id);
}

/** Índice clave → título de la biblioteca (películas y series sueltas). */
function memberIndex(titles) {
  const idx = new Map();
  for (const t of titles || []) {
    if (!canJoinCustomCollection(t)) continue;
    const { key, alt } = titleKeys(t);
    for (const k of [key, alt]) if (k && !idx.has(k)) idx.set(k, t);
  }
  return idx;
}

/**
 * Miembros de una colección propia en la biblioteca, en su orden. `missing` = guardados que no
 * están ahora (borrados del canal o aún sin cargar).
 */
export function resolveCustomCollection(id, titles) {
  const col = typeof id === 'object' ? id : getCustomCollection(id);
  if (!col) return { col: null, items: [], missing: [] };
  const idx = memberIndex(titles);
  const items = [];
  const missing = [];
  const seen = new Set();
  for (const m of col.members) {
    const t = idx.get(m.k) || (m.alt ? idx.get(m.alt) : null);
    if (!t) { missing.push(m); continue; }
    if (seen.has(t)) continue;
    seen.add(t);
    items.push({ member: m, title: t });
  }
  return { col, items, missing };
}

const yearOf = (t) => Number(String(t?.metadata?.date || t?.metadata?.release_date || t?.metadata?.first_air_date || t?.yearHint || '').slice(0, 4)) || 0;

function buildCollectionTitle(col, items) {
  const files = [];
  const seenFiles = new Set();
  for (const { title } of items) {
    for (const f of title.archivos || []) {
      if (!f || seenFiles.has(f.key)) continue;
      seenFiles.add(f.key);
      files.push({ ...f, sagaName: shownTitleName(title) || f.label, metadata: title.metadata || f.metadata, tmdbId: title.metadata?.id || f.tmdbId || title.tmdbId || null });
    }
  }
  const posterItem = (col.posterKey && items.find(({ member, title }) => member.k === col.posterKey || titleKeys(title).key === col.posterKey))
    || items.find(({ title }) => title.metadata?.poster);
  const backItem = items.find(({ title }) => title.metadata?.backdrop || title.metadata?.background);
  const ratings = items.map(({ title }) => Number(title.metadata?.imdbRating ?? title.metadata?.rating)).filter(r => r > 0);
  const rating = ratings.length ? +(ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1) : 0;
  const years = items.map(({ title }) => yearOf(title)).filter(Boolean).sort((a, b) => a - b);
  const names = items.slice(0, 6).map(({ title }) => shownTitleName(title)).filter(Boolean);
  return {
    id: `${CUSTOM_COLLECTION_PREFIX}${col.id}`,
    tipo: 'pelicula',
    isSaga: true,
    isVirtualSaga: true,
    isCustomCollection: true,
    customCollectionId: col.id,
    grupo: 'Sagas',
    nombre: col.name,
    channel: items[0].title.channel,
    origen: { tipo: 'custom_collection', collectionId: `${CUSTOM_COLLECTION_PREFIX}${col.id}` },
    memberIds: items.map(({ title }) => String(title.id)),
    archivos: files,
    ultimoMensajeFecha: Math.max(0, ...items.map(({ title }) => title.ultimoMensajeFecha || 0)),
    tmdbId: null,
    metadata: {
      type: 'collection',
      name: col.name,
      poster: posterItem?.title.metadata?.poster || null,
      backdrop: (backItem?.title.metadata?.backdrop || backItem?.title.metadata?.background) || null,
      overview: `Colección propia · ${items.length} ${items.length === 1 ? 'título' : 'títulos'}: ${names.join(', ')}${items.length > names.length ? '…' : ''}`,
      date: years.length ? `${years[0]}-01-01` : '',
      rating,
      imdbRating: rating,
      _customCollection: true,
    },
  };
}

/**
 * Aplica nombres personalizados y añade las colecciones propias. Las colecciones propias son
 * «virtuales» (isVirtualSaga): attachAutoCollections() las descarta y las vuelve a crear en cada
 * pasada, como las de TMDB.
 */
export function applyLibraryCustomizations(titles) {
  if (!Array.isArray(titles)) return titles;
  const base = titles.filter(t => !t?.isCustomCollection);
  const names = new Map();
  for (const t of base) {
    applyNameTo(t);
    if (t.metadata?._customName && !t.isSaga) {
      for (const f of t.archivos || []) if (f?.key != null) names.set(String(f.key), t.metadata._customName);
    }
  }
  fileNames = names;
  const out = base;
  for (const col of listCustomCollections()) {
    const { items } = resolveCustomCollection(col, base);
    if (items.length) out.push(buildCollectionTitle(col, items));
  }
  return out;
}

export function isCustomCollectionTitle(t) {
  return Boolean(t?.isCustomCollection);
}
