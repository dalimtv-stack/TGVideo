// src/player/chapterParser.js
// Lee los capítulos embebidos en MKV (Chapters de Matroska) y MP4 (Nero «chpl» y pistas de
// capítulos QuickTime) a partir de un lector de rangos. Solo descarga cabeceras e índices pequeños.
// read(start, endInclusive) => Promise<Uint8Array>

const HEAD_BYTES = 1024 * 1024;
const MAX_CHAPTERS_BYTES = 1024 * 1024;
const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MAX_SAMPLES = 500;
const utf8 = new TextDecoder('utf-8');

const MKV = {
  EBML: 0x1A45DFA3, SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, SEEK: 0x4DBB, SEEK_ID: 0x53AB,
  SEEK_POS: 0x53AC, CHAPTERS: 0x1043A770, EDITION: 0x45B9, ATOM: 0xB6, TIME_START: 0x91,
  HIDDEN: 0x98, ENABLED: 0x4598, DISPLAY: 0x80, STRING: 0x85, CLUSTER: 0x1F43B675,
};

function readUint(buf, start, len) {
  let v = 0;
  for (let i = 0; i < len && start + i < buf.length; i++) v = v * 256 + buf[start + i];
  return v;
}

// ---------------------------------------------------------------- MKV

function readVint(buf, pos, keepMarker) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  if (len > 8 || pos + len > buf.length) return null;
  let value = keepMarker ? first : (first & (mask - 1));
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xFF) allOnes = false;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

function elementHeader(buf, pos) {
  const id = readVint(buf, pos, true);
  if (!id) return null;
  const size = readVint(buf, pos + id.len, false);
  if (!size) return null;
  return { id: id.value, dataStart: pos + id.len + size.len, size: size.unknown ? -1 : size.value };
}

function eachChild(buf, start, end, cb) {
  let p = start;
  while (p < end) {
    const h = elementHeader(buf, p);
    if (!h || h.size < 0) break;
    const dataEnd = Math.min(end, h.dataStart + h.size);
    cb(h.id, h.dataStart, dataEnd);
    p = h.dataStart + h.size;
  }
}

function parseAtom(buf, start, end, out) {
  let time = null;
  let hidden = false;
  let enabled = true;
  let title = '';
  eachChild(buf, start, end, (id, a, b) => {
    if (id === MKV.TIME_START) time = readUint(buf, a, b - a);
    else if (id === MKV.HIDDEN) hidden = readUint(buf, a, b - a) === 1;
    else if (id === MKV.ENABLED) enabled = readUint(buf, a, b - a) !== 0;
    else if (id === MKV.DISPLAY && !title) {
      eachChild(buf, a, b, (id2, c, d) => {
        if (id2 === MKV.STRING && !title) title = utf8.decode(buf.subarray(c, d)).trim();
      });
    } else if (id === MKV.ATOM) parseAtom(buf, a, b, out);
  });
  if (time != null && !hidden && enabled) out.push({ start: time / 1e9, title });
}

function parseMkvChaptersElement(buf, start, end) {
  const out = [];
  eachChild(buf, start, end, (id, a, b) => {
    if (id !== MKV.EDITION) return;
    eachChild(buf, a, b, (id2, c, d) => { if (id2 === MKV.ATOM) parseAtom(buf, c, d, out); });
  });
  return out;
}

function scanForChapters(buf) {
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x10 && buf[i + 1] === 0x43 && buf[i + 2] === 0xA7 && buf[i + 3] === 0x70) {
      const h = elementHeader(buf, i);
      if (h && h.size > 0 && h.size < MAX_CHAPTERS_BYTES) {
        const first = elementHeader(buf, h.dataStart);
        if (first && first.id === MKV.EDITION) return i;
      }
    }
  }
  return -1;
}

async function readMkvChapters(read, size, head) {
  const ebml = elementHeader(head, 0);
  if (!ebml || ebml.id !== MKV.EBML || ebml.size < 0) return [];
  const seg = elementHeader(head, ebml.dataStart + ebml.size);
  if (!seg || seg.id !== MKV.SEGMENT) return [];
  const segData = seg.dataStart;
  let chaptersPos = -1;
  let p = segData;
  while (p < head.length) {
    const el = elementHeader(head, p);
    if (!el) break;
    if (el.id === MKV.CHAPTERS) {
      if (el.size >= 0 && el.dataStart + el.size <= head.length) {
        return parseMkvChaptersElement(head, el.dataStart, el.dataStart + el.size);
      }
      chaptersPos = p;
      break;
    }
    if (el.id === MKV.SEEKHEAD && el.size >= 0) {
      eachChild(head, el.dataStart, Math.min(head.length, el.dataStart + el.size), (id, a, b) => {
        if (id !== MKV.SEEK) return;
        let seekId = 0;
        let seekPos = -1;
        eachChild(head, a, b, (id2, c, d) => {
          if (id2 === MKV.SEEK_ID) seekId = readUint(head, c, d - c);
          else if (id2 === MKV.SEEK_POS) seekPos = readUint(head, c, d - c);
        });
        if (seekId === MKV.CHAPTERS && seekPos >= 0 && chaptersPos < 0) chaptersPos = segData + seekPos;
      });
    }
    if (el.id === MKV.CLUSTER || el.size < 0) break;
    p = el.dataStart + el.size;
  }
  if (chaptersPos < 0) chaptersPos = scanForChapters(head);
  if (chaptersPos < 0 || chaptersPos >= size) return [];

  let buf = chaptersPos + 16 <= head.length && chaptersPos + 65536 <= head.length
    ? head.subarray(chaptersPos)
    : await read(chaptersPos, Math.min(size, chaptersPos + 65536) - 1);
  const el = elementHeader(buf, 0);
  if (!el || el.id !== MKV.CHAPTERS || el.size < 0) return [];
  const need = el.dataStart + el.size;
  if (need > MAX_CHAPTERS_BYTES) return [];
  if (need > buf.length) buf = await read(chaptersPos, Math.min(size, chaptersPos + need) - 1);
  return parseMkvChaptersElement(buf, el.dataStart, Math.min(buf.length, need));
}

// ---------------------------------------------------------------- MP4

function boxHeader(buf, pos) {
  if (pos + 8 > buf.length) return null;
  let size = readUint(buf, pos, 4);
  const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
  let hdr = 8;
  if (size === 1) {
    if (pos + 16 > buf.length) return null;
    size = readUint(buf, pos + 8, 8);
    hdr = 16;
  } else if (size === 0) {
    size = Infinity;
  }
  return { type, size, hdr };
}

function eachBox(buf, start, end, cb) {
  let p = start;
  while (p + 8 <= end) {
    const b = boxHeader(buf, p);
    if (!b || (b.size !== Infinity && b.size < b.hdr)) break;
    const boxEnd = b.size === Infinity ? end : Math.min(end, p + b.size);
    cb(b.type, p + b.hdr, boxEnd);
    if (b.size === Infinity) break;
    p += b.size;
  }
}

function parseChpl(buf, s, e) {
  const version = buf[s];
  let p = s + 4 + (version ? 4 : 0);
  const count = buf[p++] || 0;
  const out = [];
  for (let i = 0; i < count && p + 9 <= e; i++) {
    const start = readUint(buf, p, 8) / 1e7;
    const len = buf[p + 8];
    p += 9;
    const title = utf8.decode(buf.subarray(p, Math.min(e, p + len))).trim();
    p += len;
    out.push({ start, title });
  }
  return out;
}

function parseTrak(buf, s, e) {
  const t = { id: 0, chap: [], handler: '', timescale: 0, stts: [], stsz: [], stsc: [], stco: [] };
  const walk = (a, b) => eachBox(buf, a, b, (type, c, d) => {
    if (type === 'tkhd') t.id = readUint(buf, c + (buf[c] === 1 ? 20 : 12), 4);
    else if (type === 'tref') {
      eachBox(buf, c, d, (rt, x, y) => {
        if (rt === 'chap') for (let i = x; i + 4 <= y; i += 4) t.chap.push(readUint(buf, i, 4));
      });
    } else if (type === 'mdhd') t.timescale = readUint(buf, c + (buf[c] === 1 ? 20 : 12), 4);
    else if (type === 'hdlr') t.handler = String.fromCharCode(buf[c + 8], buf[c + 9], buf[c + 10], buf[c + 11]);
    else if (type === 'stts') {
      const n = readUint(buf, c + 4, 4);
      for (let i = 0; i < n && i < MAX_SAMPLES; i++) t.stts.push([readUint(buf, c + 8 + i * 8, 4), readUint(buf, c + 12 + i * 8, 4)]);
    } else if (type === 'stsz') {
      const fixed = readUint(buf, c + 4, 4);
      const n = Math.min(MAX_SAMPLES, readUint(buf, c + 8, 4));
      for (let i = 0; i < n; i++) t.stsz.push(fixed || readUint(buf, c + 12 + i * 4, 4));
    } else if (type === 'stsc') {
      const n = readUint(buf, c + 4, 4);
      for (let i = 0; i < n && i < MAX_SAMPLES; i++) t.stsc.push([readUint(buf, c + 8 + i * 12, 4), readUint(buf, c + 12 + i * 12, 4)]);
    } else if (type === 'stco' || type === 'co64') {
      const n = Math.min(MAX_SAMPLES, readUint(buf, c + 4, 4));
      const w = type === 'co64' ? 8 : 4;
      for (let i = 0; i < n; i++) t.stco.push(readUint(buf, c + 8 + i * w, w));
    } else if (type === 'mdia' || type === 'minf' || type === 'stbl') walk(c, d);
  });
  walk(s, e);
  return t;
}

function sampleTable(t) {
  const samples = [];
  let idx = 0;
  for (let ci = 0; ci < t.stco.length && idx < t.stsz.length; ci++) {
    let perChunk = 0;
    for (const [firstChunk, spc] of t.stsc) { if (firstChunk <= ci + 1) perChunk = spc; else break; }
    let off = t.stco[ci];
    for (let k = 0; k < perChunk && idx < t.stsz.length; k++) {
      samples.push({ offset: off, size: t.stsz[idx] });
      off += t.stsz[idx];
      idx++;
    }
  }
  let time = 0;
  let si = 0;
  for (const [count, delta] of t.stts) {
    for (let k = 0; k < count && si < samples.length; k++, si++) {
      samples[si].start = time / (t.timescale || 1);
      time += delta;
    }
  }
  return samples.filter(x => x.start != null);
}

function decodeSampleText(bytes) {
  if (bytes.length < 2) return '';
  const len = readUint(bytes, 0, 2);
  const body = bytes.subarray(2, 2 + len);
  if (body[0] === 0xFE && body[1] === 0xFF) {
    let s = '';
    for (let i = 2; i + 1 < body.length; i += 2) s += String.fromCharCode((body[i] << 8) | body[i + 1]);
    return s.trim();
  }
  return utf8.decode(body).trim();
}

async function readQuickTimeChapters(read, size, traks) {
  const refs = new Set(traks.flatMap(t => t.chap));
  const track = traks.find(t => refs.has(t.id) && (t.handler === 'text' || t.handler === 'sbtl'));
  if (!track) return [];
  const samples = sampleTable(track).filter(x => x.size > 0 && x.offset + x.size <= size);
  if (!samples.length) return [];
  const lo = Math.min(...samples.map(x => x.offset));
  const hi = Math.max(...samples.map(x => x.offset + x.size));
  const out = [];
  if (hi - lo <= 2 * 1024 * 1024) {
    const block = await read(lo, hi - 1);
    for (const x of samples) out.push({ start: x.start, title: decodeSampleText(block.subarray(x.offset - lo, x.offset - lo + x.size)) });
  } else {
    for (const x of samples.slice(0, 100)) {
      const bytes = await read(x.offset, x.offset + x.size - 1);
      out.push({ start: x.start, title: decodeSampleText(bytes) });
    }
  }
  return out;
}

async function readMp4Chapters(read, size, head) {
  let pos = 0;
  let moov = null;
  for (let guard = 0; guard < 64 && pos + 8 <= size; guard++) {
    const hdrBuf = pos + 16 <= head.length ? head.subarray(pos, pos + 16) : await read(pos, Math.min(size, pos + 16) - 1);
    const b = boxHeader(hdrBuf, 0);
    if (!b || (b.size !== Infinity && b.size < b.hdr)) break;
    if (b.type === 'moov') { moov = { start: pos, size: b.size === Infinity ? size - pos : b.size }; break; }
    if (b.size === Infinity) break;
    pos += b.size;
  }
  if (!moov || moov.size > MAX_MOOV_BYTES) return [];
  const buf = moov.start + moov.size <= head.length
    ? head.subarray(moov.start, moov.start + moov.size)
    : await read(moov.start, moov.start + moov.size - 1);
  const hdr = boxHeader(buf, 0);
  if (!hdr) return [];
  let nero = [];
  const traks = [];
  eachBox(buf, hdr.hdr, buf.length, (type, c, d) => {
    if (type === 'udta') eachBox(buf, c, d, (ut, x, y) => { if (ut === 'chpl') nero = parseChpl(buf, x, y); });
    else if (type === 'trak') traks.push(parseTrak(buf, c, d));
  });
  if (nero.length) return nero;
  return readQuickTimeChapters(read, size, traks);
}

// ---------------------------------------------------------------- API

/** Devuelve [{ start: segundos, title }] ordenado por tiempo, o [] si el archivo no tiene capítulos. */
export async function readChapters(read, size) {
  if (!size || size < 64) return [];
  const head = await read(0, Math.min(size, HEAD_BYTES) - 1);
  if (!head || head.length < 16) return [];
  let chapters = [];
  if (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3) {
    chapters = await readMkvChapters(read, size, head);
  } else if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(String.fromCharCode(head[4], head[5], head[6], head[7]))) {
    chapters = await readMp4Chapters(read, size, head);
  }
  return chapters
    .filter(c => Number.isFinite(c.start) && c.start >= 0)
    .sort((a, b) => a.start - b.start);
}
