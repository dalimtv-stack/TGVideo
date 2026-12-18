// node --experimental-vm-modules --test scripts/tests/streaming-regression.test.cjs
const { test } = require("node:test");
const assert = require("node:assert/strict"),
  vm = require("node:vm"),
  fs = require("node:fs"),
  path = require("node:path");
const root = path.resolve(__dirname, "../.."),
  CHUNK = 512 * 1024;
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
function clock() {
  let t = 100000,
    n = 0;
  const timers = new Map();
  class D extends Date {
    static now() {
      return t;
    }
  }
  return {
    Date: D,
    performance: { now: () => t },
    setTimeout: (fn, ms = 0) => {
      const id = ++n;
      timers.set(id, { fn, at: t + ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => ++n,
    clearInterval() {},
    async advance(ms) {
      const target = t + ms;
      await flush();
      while (true) {
        let chosen;
        for (const e of timers)
          if (e[1].at <= target && (!chosen || e[1].at < chosen[1].at))
            chosen = e;
        if (!chosen) break;
        t = chosen[1].at;
        timers.delete(chosen[0]);
        chosen[1].fn();
        await flush();
      }
      t = target;
      await flush();
    },
  };
}
async function load(file, mocks = {}, globals = {}) {
  const context = vm.createContext({
    console: { info() {}, warn() {}, log() {}, table() {} },
    Uint8Array,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance,
    ...globals,
  });
  const cache = new Map();
  async function moduleFor(filename) {
    if (cache.has(filename)) return cache.get(filename);
    const m = new vm.SourceTextModule(fs.readFileSync(filename, "utf8"), {
      context,
      identifier: filename,
    });
    cache.set(filename, m);
    await m.link(async (spec, parent) => {
      if (Object.hasOwn(mocks, spec)) {
        const key = "mock:" + spec;
        if (!cache.has(key)) {
          const exports = mocks[spec];
          cache.set(
            key,
            new vm.SyntheticModule(
              Object.keys(exports),
              function () {
                for (const [k, v] of Object.entries(exports))
                  this.setExport(k, v);
              },
              { context },
            ),
          );
        }
        return cache.get(key);
      }
      return moduleFor(path.resolve(path.dirname(parent.identifier), spec));
    });
    return m;
  }
  const m = await moduleFor(path.join(root, file));
  await m.evaluate();
  return m.namespace;
}
const profile = {
  "../settings/loadMode.js": {
    getLoadProfile: () => ({ concurrency: 8, connections: 2, aheadChunks: 80 }),
  },
};
test("FLOOD_WAIT reduce 4 → 2 → 1 una sola vez por episodio y escalona la recuperación", async () => {
  const c = clock(),
    g = await load("src/player/tgRateGate.js", profile, c),
    client = {};
  for (let i = 0; i < 4; i++) await g.acquire(client);
  g.noteFlood(client, 1);
  g.noteFlood(client, 1);
  assert.equal(g.getGateStats().limit, 2);
  for (let i = 0; i < 4; i++) g.release(client);
  let granted = 0;
  const a = g.acquire(client).then(() => granted++),
    b = g.acquire(client).then(() => granted++);
  await c.advance(1249);
  assert.equal(granted, 0);
  await c.advance(1);
  assert.equal(granted, 1);
  await c.advance(149);
  assert.equal(granted, 1);
  await c.advance(1);
  await Promise.all([a, b]);
  assert.equal(granted, 2);
  g.noteFlood(client, 2);
  assert.equal(g.getGateStats().limit, 1);
});
test("Urgente va delante de precarga y un vídeo cerrado no ocupa turno", async () => {
  const g = await load("src/player/tgRateGate.js", profile, clock()),
    client = {};
  for (let i = 0; i < 4; i++) await g.acquire(client);
  const order = [];
  const normal = g.acquire(client).then(() => order.push("normal")),
    closed = g.acquire(client, { urgent: true, isClosed: () => true }),
    urgent = g
      .acquire(client, { urgent: true })
      .then(() => order.push("urgent"));
  g.release(client);
  await flush();
  assert.equal(await closed, false);
  assert.deepEqual(order, ["urgent"]);
  g.release(client);
  await Promise.all([normal, urgent]);
  assert.deepEqual(order, ["urgent", "normal"]);
});
function downloads(events, fetch, seconds = 1) {
  return {
    ...profile,
    "big-integer": { default: (n) => n },
    "../core/telegram.js": {
      ensureConnected: async () => {},
      resetExportedSenders: async () => events.push("reset"),
    },
    "./tgSenderPool.js": {
      fileInfoOf: () => ({}),
      downloadChunkPooled: fetch,
      resetSenderPools: () => events.push("reset"),
      floodWaitSeconds: (e) => (e.flood ? seconds : 0),
    },
    "./tgRateGate.js": {
      acquire: async () => {
        events.push("acquire");
        return true;
      },
      release: () => events.push("release"),
      noteFlood: () => events.push("pause"),
    },
  };
}
test("La pausa se aplica ANTES de liberar el turno", async () => {
  const events = [];
  let n = 0;
  const m = await load(
    "src/player/tgDownloadPool.js",
    downloads(events, async () => {
      if (!n++) throw { flood: true };
      return new Uint8Array(CHUNK);
    }),
  );
  assert.equal(
    (
      await m.fetchTelegramChunk({
        client: {},
        media: {},
        idx: 0,
        fileSize: CHUNK,
      })
    ).length,
    CHUNK,
  );
  assert.deepEqual(events, [
    "acquire",
    "pause",
    "release",
    "acquire",
    "release",
  ]);
});
test("Una espera larga protege otras descargas sin reiniciar conexiones", async () => {
  const events = [],
    m = await load(
      "src/player/tgDownloadPool.js",
      downloads(
        events,
        async () => {
          throw { flood: true };
        },
        60,
      ),
    );
  await assert.rejects(
    m.fetchTelegramChunk({ client: {}, media: {}, idx: 0, fileSize: CHUNK }),
  );
  assert.deepEqual(events, ["acquire", "pause", "release"]);
});
test("Un bloque corto se reintenta y el último acepta su longitud exacta", async () => {
  const c = clock();
  let n = 0;
  const m = await load(
    "src/player/tgDownloadPool.js",
    downloads([], async () => new Uint8Array(++n === 1 ? 8 : CHUNK)),
    c,
  );
  const result = m.fetchTelegramChunk({
    client: {},
    media: {},
    idx: 0,
    fileSize: CHUNK,
  });
  await c.advance(400);
  assert.equal((await result).length, CHUNK);
  assert.equal(n, 2);
  const last = await load(
    "src/player/tgDownloadPool.js",
    downloads([], async () => new Uint8Array(13)),
  );
  assert.equal(
    (
      await last.fetchTelegramChunk({
        client: {},
        media: {},
        idx: 1,
        fileSize: CHUNK + 13,
      })
    ).length,
    13,
  );
});
const stores = {
  ...profile,
  "./tgDownloadPool.js": { TG_CHUNK: CHUNK },
  "./tgRateGate.js": {
    currentLimit: () => 4,
    getGateStats: () => ({ limit: 4, floods: 0 }),
    setGateBypass() {},
  },
};
test("peek y get comparten una única descarga", async () => {
  const m = await load("src/player/readAhead.js", stores, clock());
  let n = 0,
    finish;
  const s = m.createChunkStore(() => {
    n++;
    return new Promise((r) => (finish = r));
  }, CHUNK);
  const a = s.peek(0),
    b = s.get(0);
  await flush();
  assert.equal(a, b);
  assert.equal(n, 1);
  finish(new Uint8Array(CHUNK));
  await a;
  s.clear();
});
test("La caché no expulsa promesas en vuelo ni se repuebla tras cerrar", async () => {
  const m = await load("src/player/readAhead.js", stores, {
      ...clock(),
      window: { __tgTune: { aheadChunks: 1, maxCached: 1, concurrency: 1 } },
    }),
    calls = new Map(),
    finishes = [];
  const s = m.createChunkStore((i) => {
    calls.set(i, (calls.get(i) || 0) + 1);
    return new Promise((r) => finishes.push(r));
  }, CHUNK * 21);
  const pending = Array.from({ length: 21 }, (_, i) => s.get(i));
  s.get(0);
  await flush();
  assert.equal(calls.get(0), 1);
  s.clear();
  finishes.forEach((f) => f(new Uint8Array(CHUNK)));
  await Promise.all(pending);
  await flush();
  assert.equal(s.info().cached, 0);
});
test("Los bytes mantienen sus posiciones y se rechazan huecos", async () => {
  const m = await load("src/player/readAhead.js", stores, clock()),
    a = new Uint8Array(CHUNK).fill(1),
    b = new Uint8Array(3).fill(2);
  assert.deepEqual(
    [...m.sliceChunks([a, b], 0, CHUNK - 2, CHUNK + 2)],
    [1, 1, 2, 2, 2],
  );
  assert.throws(
    () => m.sliceChunks([a.subarray(0, CHUNK - 1), b], 0, CHUNK - 2, CHUNK + 2),
    /incompleto/,
  );
  assert.throws(() => m.sliceChunks([b], 0, 0, 9), /incompleto/);
});
test("Una petición lenta no se duplica fuera del planificador", async () => {
  const c = clock();
  let count = 0,
    finish;
  class GetFile {
    constructor(a) {
      Object.assign(this, a);
    }
  }
  class Other {
    constructor(a) {
      Object.assign(this, a);
    }
  }
  const Api = {
    upload: { GetFile, FileCdnRedirect: class {} },
    help: { GetNearestDc: Other },
    InvokeWithLayer: Other,
    InitConnection: Other,
    Ping: Other,
  };
  const base = {
    authKey: { getKey: () => 1 },
    isConnected: () => true,
    send: (r) => {
      if (r instanceof GetFile) {
        count++;
        return new Promise((f) => (finish = f));
      }
      return Promise.resolve({});
    },
  };
  class Sender {
    async connect() {
      return true;
    }
    async disconnect() {}
    isConnected() {
      return true;
    }
    send(r) {
      if (r instanceof GetFile) count++;
      return Promise.resolve({});
    }
  }
  const client = {
    getSender: async () => base,
    getDC: async () => ({ ipAddress: "test", port: 443 }),
    _initRequest: {},
    _connection: class {},
  };
  const m = await load(
    "src/player/tgSenderPool.js",
    {
      ...profile,
      "big-integer": { default: (n) => n },
      telegram: { Api, utils: {} },
      "telegram/network": { MTProtoSender: Sender },
      "telegram/tl/AllTLObjects": { LAYER: 198 },
    },
    c,
  );
  const promise = m.downloadChunkPooled(
    client,
    { dcId: 4, location: {} },
    0,
    CHUNK,
  );
  await c.advance(4000);
  assert.equal(count, 1);
  finish({ bytes: new Uint8Array(CHUNK) });
  assert.equal((await promise).length, CHUNK);
  m.resetSenderPools(client);
});
async function worker(size, short = false) {
  const requests = [];
  const client = {
    postMessage(p, ports) {
      requests.push([p.start, p.end]);
      const length = Math.max(0, Math.min(size - 1, p.end) - p.start + 1);
      const data = new Uint8Array(
        short && requests.length > 1 ? length - 1 : length,
      );
      for (let i = 0; i < data.length; i++) data[i] = (p.start + i) % 251;
      ports[0].postMessage({ size, mime: "video/mp4", data: data.buffer });
      ports[0].close();
    },
  };
  const context = vm.createContext({
    MessageChannel,
    Response,
    Request,
    ReadableStream,
    Uint8Array,
    AbortController,
    URL,
    setTimeout,
    clearTimeout,
    self: { addEventListener() {}, clients: { get: async () => client } },
  });
  vm.runInContext(
    fs.readFileSync(path.join(root, "public/sw.js"), "utf8"),
    context,
  );
  return {
    requests,
    handle: (range) => {
      const request = new Request("https://tgvideo.test/tgstream/id/video", {
        headers: range ? { Range: range } : {},
      });
      return context.handleStream(
        { request, clientId: "test" },
        new URL(request.url),
      );
    },
  };
}
test("Web entrega el primer bloque sin esperar 4 MB y conserva cada byte en una respuesta continua", async () => {
  const size = CHUNK * 3 + 7,
    h = await worker(size),
    r = await h.handle("bytes=0-");
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("Content-Range"), `bytes 0-${size - 1}/${size}`);
  assert.equal(h.requests.length, 1);
  const reader = r.body.getReader(),
    first = await reader.read();
  assert.equal(first.value.length, CHUNK);
  assert.equal(h.requests.length, 1);
  const chunks = [first.value];
  while (true) {
    const v = await reader.read();
    if (v.done) break;
    chunks.push(v.value);
  }
  const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  assert.equal(bytes.length, size);
  for (let i = 0; i < size; i++) assert.equal(bytes[i], i % 251);
  assert.equal(h.requests.length, 4);
});
test("Web soporta rangos acotados, sufijos y respuesta completa", async () => {
  const h = await worker(CHUNK + 17),
    bounded = await h.handle("bytes=3-9");
  assert.deepEqual(
    [...new Uint8Array(await bounded.arrayBuffer())],
    [3, 4, 5, 6, 7, 8, 9],
  );
  const suffix = await h.handle("bytes=-7");
  assert.equal((await suffix.arrayBuffer()).byteLength, 7);
  assert.equal(
    suffix.headers.get("Content-Range"),
    `bytes ${CHUNK + 10}-${CHUNK + 16}/${CHUNK + 17}`,
  );
  const full = await h.handle();
  assert.equal(full.status, 200);
  assert.equal((await full.arrayBuffer()).byteLength, CHUNK + 17);
});
test("Cancelar no descarga el resto y un bloque truncado no se acepta", async () => {
  const h = await worker(CHUNK * 5),
    r = await h.handle("bytes=0-"),
    reader = r.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(h.requests.length, 1);
  const bad = await worker(CHUNK * 2, true),
    broken = await bad.handle("bytes=0-");
  await assert.rejects(broken.arrayBuffer(), /incompleto/);
});
