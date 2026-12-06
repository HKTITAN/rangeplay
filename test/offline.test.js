// Offline start: the service worker's cache and version logic (src/offline-sw.js, run in a sandbox with an in-memory
// Cache API), the default scope (src/offline.js) and doctor's offline check.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { offlineScope } from '../src/offline.js';
import { createServer } from '../tools/serve.js';
import { doctor } from '../tools/doctor.js';

const SCOPE = 'https://game.test/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- an in-memory CacheStorage, enough for the worker ----
class MemoryCache {
  entries = new Map();   // url -> { body, status, statusText, headers }
  static url(req) {
    return typeof req === 'string' ? req : req.url;
  }
  async put(req, res) {
    this.entries.set(MemoryCache.url(req), { body: await res.arrayBuffer(), status: res.status, statusText: res.statusText, headers: [...res.headers] });
  }
  async match(req, { ignoreSearch = false } = {}) {
    const want = MemoryCache.url(req);
    const strip = (u) => (ignoreSearch ? u.split('?')[0] : u);
    for (const [url, e] of this.entries) {
      if (strip(url) === strip(want)) return new Response(e.body.slice(0), { status: e.status, statusText: e.statusText, headers: e.headers });
    }
    return undefined;
  }
  async keys() {
    return [...this.entries.keys()].map((u) => new Request(u));
  }
  async delete(req) {
    return this.entries.delete(MemoryCache.url(req));
  }
}
class MemoryCacheStorage {
  caches = new Map();
  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, new MemoryCache());
    return this.caches.get(name);
  }
  async keys() {
    return [...this.caches.keys()];
  }
  async delete(name) {
    return this.caches.delete(name);
  }
  async has(name) {
    return this.caches.has(name);
  }
}

// A deployment: url path -> body. `online` false makes every fetch fail like a browser with the network off.
function makeWorker() {
  const site = new Map();
  const net = { online: true, fetched: [] };
  const fetch = async (req) => {
    const url = typeof req === 'string' ? req : req.url;
    net.fetched.push(url);
    if (!net.online) throw new TypeError('Failed to fetch');
    const path = new URL(url).pathname;
    if (!site.has(path)) return new Response('not found', { status: 404 });
    return new Response(site.get(path), {
      status: 200,
      headers: { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'text/javascript', 'Cross-Origin-Opener-Policy': 'same-origin' },
    });
  };
  const caches = new MemoryCacheStorage();
  const self = { registration: { scope: SCOPE }, addEventListener() {}, skipWaiting() {}, clients: { claim: async () => {} } };
  const context = vm.createContext({ self, caches, fetch, Request, Response, Headers, URL, crypto: globalThis.crypto, console, Date });
  vm.runInContext(readFileSyncText('../src/offline-sw.js'), context, { filename: 'offline-sw.js' });
  const sw = self.rangeplayOffline;
  // What the browser does with a fetch event: the worker answers only what shouldHandle() accepts.
  const get = async (path, { range = null, navigate = false } = {}) => {
    const url = new URL(path, SCOPE).href;
    const request = navigate
      ? { url, method: 'GET', mode: 'navigate', headers: new Headers() }
      : new Request(url, { headers: range ? { Range: range } : {} });
    if (!sw.shouldHandle(request)) return { bypassed: true };
    const pending = [];
    const res = await sw.respond(request, (p) => pending.push(p));
    await Promise.all(pending);
    return { res, text: await res.text() };
  };
  return { sw, site, net, caches, get };
}

import { readFileSync } from 'node:fs';
function readFileSyncText(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

// One page load of the game: the page, the runtime, the engine and the manifest.
async function run(w, { commit = true } = {}) {
  const since = Date.now();
  await sleep(2);
  const got = {};
  for (const path of ['/game/', '/src/host.js', '/game/engine.js', '/game/dist/manifest.json']) got[path] = (await w.get(path, { navigate: path === '/game/' })).text;
  const snapshot = commit ? await w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json' }) : null;
  await sleep(2);
  return { got, snapshot };
}

function deploy(w, version) {
  w.site.set('/game/', `<!doctype html><p>page ${version}`);
  w.site.set('/src/host.js', `// host ${version}`);
  w.site.set('/game/engine.js', `// engine ${version}`);
  w.site.set('/game/dist/manifest.json', JSON.stringify({ version }));
}

test('offline: the worker leaves game data, other origins and non-GET requests alone', () => {
  const { sw } = makeWorker();
  const req = (url, init) => new Request(url, init);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/engine.js')), true);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/dist/manifest.json')), true);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/dist/data/ab/' + 'ab'.repeat(16))), false, 'content-addressed object');
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/whatever.bin', { headers: { Range: 'bytes=0-9' } })), false, 'Range request');
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/engine.js', { method: 'POST', body: 'x' })), false);
  assert.equal(sw.shouldHandle(req('https://cdn.test/game/engine.js')), false, 'other origin');
});

test('offline: Range requests are never answered or cached by the worker', async () => {
  const w = makeWorker();
  w.site.set('/game/big.pak', 'x'.repeat(100));
  assert.deepEqual(await w.get('/game/big.pak', { range: 'bytes=0-9' }), { bypassed: true });
  for (const c of w.caches.caches.values()) assert.equal(c.entries.size, 0);
});

test('offline: network first, and nothing is served offline before a run commits', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w, { commit: false });
  w.net.online = false;
  await assert.rejects(w.get('/game/engine.js'), /Failed to fetch/);
});

test('offline: a committed run starts with no network, with the isolation headers', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const { snapshot } = await run(w);
  const hash = createHash('sha256').update(JSON.stringify({ version: 'v1' })).digest('hex');
  assert.equal(snapshot.manifests[SCOPE + 'game/dist/manifest.json'], hash);
  assert.match(snapshot.cache, new RegExp('^rangeplay-offline-1 ' + hash.slice(0, 16)));
  w.net.online = false;
  const { res, text } = await w.get('/game/engine.js');
  assert.equal(text, '// engine v1');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp', 'added: the stored response lacked it');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(res.headers.get('x-rangeplay-staged'), null);
  // the same page with another query string
  assert.equal((await w.get('/game/?wad=1', { navigate: true })).text, '<!doctype html><p>page v1');
});

test('offline: a run that loaded a new manifest but never started does not mix versions', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w);
  deploy(w, 'v2');
  // v2's run fetches the new manifest, then fails before its first frame: no commit
  await w.get('/game/dist/manifest.json');
  w.net.online = false;
  assert.equal((await w.get('/game/dist/manifest.json')).text, JSON.stringify({ version: 'v1' }));
  assert.equal((await w.get('/game/engine.js')).text, '// engine v1');
});

test('offline: back online, the next run picks up the new engine and manifest together', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const first = await run(w);
  deploy(w, 'v2');
  const second = await run(w);
  assert.equal(second.got['/game/engine.js'], '// engine v2', 'online: the network answers, not the snapshot');
  assert.notEqual(second.snapshot.cache, first.snapshot.cache);
  assert.equal(await w.caches.has(first.snapshot.cache), false, 'the old snapshot is deleted');
  w.net.online = false;
  for (const [path, want] of [['/game/engine.js', '// engine v2'], ['/src/host.js', '// host v2'], ['/game/dist/manifest.json', JSON.stringify({ version: 'v2' })]]) {
    assert.equal((await w.get(path)).text, want, path);
  }
});

test('offline: commit fetches what the page loaded before the worker controlled it', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const since = Date.now();
  await sleep(2);
  // first visit: the page and host.js loaded before the worker was in control, so it never saw them
  await w.get('/game/engine.js');
  await w.get('/game/dist/manifest.json');
  const snapshot = await w.sw.commit({ since, urls: [SCOPE + 'game/', SCOPE + 'src/host.js', 'https://cdn.test/x.js'], manifest: SCOPE + 'game/dist/manifest.json' });
  assert.equal(snapshot.files, 4);
  assert.ok(!w.net.fetched.includes('https://cdn.test/x.js'));
  w.net.online = false;
  assert.equal((await w.get('/src/host.js')).text, '// host v1');
  assert.equal((await w.get('/game/', { navigate: true })).text, '<!doctype html><p>page v1');
});

test('offline: commit refuses a manifest this run did not load, and a version change starts afresh', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w);
  const since = Date.now();
  await sleep(2);
  await w.get('/game/engine.js');
  await assert.rejects(w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json' }), /was not loaded by this run/);
  const snap = await w.sw.commit({ since, version: '2' });
  assert.equal(snap.files, 1, 'nothing carried over from the version "" snapshot');
  assert.equal(Object.keys(snap.manifests).length, 0);
});

test('offline: the default scope is the deepest folder holding the page and the runtime', () => {
  assert.equal(offlineScope('https://a.test/examples/freedoom/', 'https://a.test/src/offline.js'), 'https://a.test/');
  assert.equal(offlineScope('https://a.test/game/index.html', 'https://a.test/game/rangeplay/src/offline.js'), 'https://a.test/game/');
  assert.equal(offlineScope('https://a.test/game/', 'https://a.test/game/offline.js'), 'https://a.test/game/');
});

test('doctor: reports whether a page has offline start, and whether its worker may control the runtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rp-offline-'));
  try {
    await mkdir(join(dir, 'game'), { recursive: true });
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, 'lib'), { recursive: true });
    await writeFile(join(dir, 'game', 'index.html'), '<!doctype html><script type="module" src="./main.js"></script>');
    await writeFile(join(dir, 'game', 'main.js'), "import { registerOffline } from '../src/offline.js';\nconst offline = await registerOffline();\n");
    await writeFile(join(dir, 'src', 'offline-sw.js'), await readFile(new URL('../src/offline-sw.js', import.meta.url)));
    await writeFile(join(dir, 'plain.html'), '<!doctype html><script type="module" src="./plain.js"></script>');
    await writeFile(join(dir, 'plain.js'), 'console.log(1)');
    await writeFile(join(dir, 'lib', 'index.html'), '<!doctype html><script type="module">import { registerOffline } from "../nowhere/offline.js"; registerOffline();</script>');
    const server = createServer({ root: dir });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const said = async (path) => (await doctor({ url: base + path })).checks.filter((c) => /offline/.test(c.what)).map((c) => c.level + ': ' + c.what);
    try {
      assert.deepEqual(await said('game/'), ['ok: offline start: the page registers /src/offline-sw.js']);
      assert.deepEqual(await said('plain.html'), ['note: offline start is off: the page does not call registerOffline()']);
      assert.deepEqual(await said('lib/'), ['warn: offline start: the service worker answers HTTP 404']);
    } finally {
      await new Promise((r) => server.close(r));
    }

    // a host without Service-Worker-Allowed: the worker in src/ cannot control /game/
    const { createServer: http } = await import('node:http');
    const bare = http(async (req, res) => {
      const path = new URL(req.url, 'http://x').pathname;
      try {
        const body = await readFile(join(dir, path.endsWith('/') ? path + 'index.html' : path));
        res.writeHead(200, { 'Content-Type': path.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    await new Promise((r) => bare.listen(0, '127.0.0.1', r));
    try {
      const r = await doctor({ url: `http://127.0.0.1:${bare.address().port}/game/` });
      const line = r.checks.find((c) => /offline/.test(c.what));
      assert.equal(line.level, 'warn');
      assert.match(line.what, /cannot control \//);
      assert.match(line.detail, /Service-Worker-Allowed/);
    } finally {
      await new Promise((r) => bare.close(r));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
