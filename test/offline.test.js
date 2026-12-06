// Offline start: the service worker's cache and version logic (src/offline-sw.js, run in a sandbox with an in-memory
// Cache API and a fake network), the default scope (src/offline.js) and doctor's offline check.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { offlineScope } from '../src/offline.js';
import { createServer } from '../tools/serve.js';
import { doctor } from '../tools/doctor.js';

const SCOPE = 'https://game.test/';
const SW_SOURCE = readFileSync(new URL('../src/offline-sw.js', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (text) => createHash('sha256').update(text).digest('hex');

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
    const strip = (u) => (ignoreSearch ? u.split('?')[0] : u);
    const want = strip(MemoryCache.url(req));
    for (const [url, e] of this.entries) {
      if (strip(url) === want) return new Response(e.body.slice(0), { status: e.status, statusText: e.statusText, headers: e.headers });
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

// A site (path -> body) behind a network that can be off, fail some paths, or hang.
function makeWorker() {
  const site = new Map();
  const net = { online: true, failing: new Set(), hang: false, delayMs: 0, fetched: [] };
  const fetch = async (req, init = {}) => {
    if (net.delayMs) await sleep(net.delayMs);
    const url = typeof req === 'string' ? req : req.url;
    net.fetched.push(url);
    const path = new URL(url).pathname;
    if (net.hang) {
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)));
    }
    if (!net.online || net.failing.has(path)) return Promise.reject(new TypeError('Failed to fetch'));
    if (!site.has(path)) return Promise.resolve(new Response('not found', { status: 404 }));
    const { body, headers = {} } = site.get(path);
    return Promise.resolve(new Response(body, {
      status: 200,
      headers: { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'text/javascript', 'Cross-Origin-Opener-Policy': 'same-origin', ...headers },
    }));
  };
  const caches = new MemoryCacheStorage();
  const clientUrls = new Map();   // worker client id -> its script URL, for self.clients.get()
  const self = {
    registration: { scope: SCOPE }, addEventListener() {}, skipWaiting() {},
    clients: { claim: async () => {}, get: async (id) => (clientUrls.has(id) ? { id, url: clientUrls.get(id) } : undefined) },
  };
  const context = vm.createContext({ self, caches, fetch, Request, Response, Headers, URL, AbortController, crypto: globalThis.crypto, console, Date, setTimeout, clearTimeout });
  vm.runInContext(SW_SOURCE, context, { filename: 'offline-sw.js' });
  const sw = self.rangeplayOffline;
  // What the browser does with a fetch event: the worker answers only what shouldHandle() accepts.
  // client: the page (or worker) asking; navigate: a page load, which creates client `client`; worker: the id of the
  // worker a worker-script request creates (resultingClientId, unless noResultingId: some browsers leave it empty).
  const get = async (path, { range = null, client = 'tab1', navigate, worker = null, noResultingId = false, referrer = '' } = {}) => {
    const url = new URL(path, SCOPE).href;
    navigate ??= !worker && !/\.[a-z]+$/.test(new URL(url).pathname);
    const plain = (mode, destination) => ({ url, method: 'GET', mode, destination, referrer, cache: 'default', headers: new Headers() });
    let request, ids;
    if (navigate) [request, ids] = [plain('navigate', 'document'), { clientId: '', resultingClientId: client }];
    else if (worker) {
      clientUrls.set(worker, url);
      [request, ids] = [plain('same-origin', 'worker'), { clientId: client, resultingClientId: noResultingId ? '' : worker }];
    } else if (referrer) [request, ids] = [plain('same-origin', 'worker'), { clientId: client, resultingClientId: '' }];
    else [request, ids] = [new Request(url, { headers: range ? { Range: range } : {} }), { clientId: client, resultingClientId: '' }];
    if (!sw.shouldHandle(request)) return { bypassed: true };
    const pending = [];
    const res = await sw.respond(request, (p) => pending.push(p), ids);
    await Promise.all(pending);
    return { res, text: await res.text() };
  };
  const set = (path, body, headers) => site.set(path, { body, headers });
  return { sw, site, set, net, caches, get };
}

const GAME = ['/game/', '/src/host.js', '/game/engine.js', '/game/dist/manifest.json'];
function deploy(w, v, { game = 'game', runtime = true } = {}) {
  w.set(`/${game}/`, `page ${game} ${v}`);
  if (runtime) w.set('/src/host.js', `host ${v}`);
  w.set(`/${game}/engine.js`, `engine ${game} ${v}`);
  w.set(`/${game}/dist/manifest.json`, `{"game":"${game}","v":"${v}"}`);
}
const files = (game) => GAME.map((p) => p.replace('/game/', `/${game}/`));

// One page load of a game, committed at its "first frame" unless commit is false.
async function run(w, { game = 'game', commit = true } = {}) {
  const since = Date.now();
  await sleep(2);
  const got = {};
  for (const path of files(game)) got[path] = (await w.get(path)).text;
  const snapshot = commit ? await w.sw.commit({ since, manifest: `${SCOPE}${game}/dist/manifest.json`, client: 'tab1' }) : null;
  await sleep(2);
  return { got, snapshot };
}
async function offline(w, game = 'game') {
  w.net.online = false;
  const got = {};
  for (const path of files(game)) got[path] = (await w.get(path)).text;
  return got;
}

test('offline: the worker leaves game data, no-store, other origins and non-GET requests alone', () => {
  const { sw } = makeWorker();
  const req = (url, init) => new Request(url, init);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/engine.js')), true);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/dist/manifest.json')), true);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/dist/data/ab/' + 'ab'.repeat(16))), false, 'content-addressed object');
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/whatever.bin', { headers: { Range: 'bytes=0-9' } })), false, 'Range request');
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/dist/manifest.json', { cache: 'no-store' })), false, 'no-store request');
  assert.equal(sw.shouldHandle(req(SCOPE + 'api/me', { headers: { 'Cache-Control': 'no-store' } })), false);
  assert.equal(sw.shouldHandle(req(SCOPE + 'game/engine.js', { method: 'POST', body: 'x' })), false);
  assert.equal(sw.shouldHandle(req('https://cdn.test/game/engine.js')), false, 'other origin');
});

test('offline: Range requests are never answered or kept', async () => {
  const w = makeWorker();
  w.set('/game/big.pak', 'x'.repeat(100));
  assert.deepEqual(await w.get('/game/big.pak', { range: 'bytes=0-9' }), { bypassed: true });
  for (const c of w.caches.caches.values()) assert.equal(c.entries.size, 0);
});

test('offline: nothing is served offline before a run commits', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w, { commit: false });
  w.net.online = false;
  await assert.rejects(w.get('/game/'), /Failed to fetch/);
});

test('offline: a committed run starts with no network, with the isolation headers', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const { snapshot } = await run(w);
  const hash = sha('{"game":"game","v":"v1"}');
  assert.equal(snapshot.committed, true);
  assert.equal(snapshot.manifests[SCOPE + 'game/dist/manifest.json'], hash);
  assert.match(snapshot.cache, new RegExp('^rangeplay-offline-1 ' + hash.slice(0, 16)));
  assert.deepEqual(await offline(w), { '/game/': 'page game v1', '/src/host.js': 'host v1', '/game/engine.js': 'engine game v1', '/game/dist/manifest.json': '{"game":"game","v":"v1"}' });
  const { res } = await w.get('/game/engine.js');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp', 'added: the stored response lacked it');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  // the same page with another query string, or without its slash
  assert.equal((await w.get('/game/?wad=1')).text, 'page game v1');
  assert.equal((await w.get('/game')).text, 'page game v1');
  // and committing an offline run keeps the snapshot
  assert.equal((await w.sw.commit({ since: 0, client: 'tab1' })).committed, false);
});

test('offline: an online run never falls back to stored files, so it cannot mix versions', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w);
  deploy(w, 'v2');
  // a flaky network: the v2 page and manifest arrive, the engine does not
  w.net.failing.add('/game/engine.js');
  assert.equal((await w.get('/game/')).text, 'page game v2');
  await assert.rejects(w.get('/game/engine.js'), /Failed to fetch/, 'not engine v1 from the snapshot');
  assert.equal((await w.get('/game/dist/manifest.json')).text, '{"game":"game","v":"v2"}');
  // that run never reached its first frame, so the snapshot is still all v1
  assert.deepEqual(Object.values(await offline(w)), ['page game v1', 'host v1', 'engine game v1', '{"game":"game","v":"v1"}']);
});

test('offline: an offline run stays offline when the network comes back mid-start', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w);
  deploy(w, 'v2');
  w.net.online = false;
  assert.equal((await w.get('/game/')).text, 'page game v1');
  w.net.online = true;
  assert.equal((await w.get('/game/engine.js')).text, 'engine game v1', 'the run that started on v1 stays on v1');
  // the next navigation finds the network, and that run uses v2 throughout
  assert.equal((await w.get('/game/')).text, 'page game v2');
  assert.equal((await w.get('/game/engine.js')).text, 'engine game v2');
});

test('offline: a network that says nothing counts as offline once there is a snapshot', async () => {
  const w = makeWorker();
  w.sw.config.navigationTimeoutMs = 50;
  deploy(w, 'v1');
  await run(w);
  w.net.hang = true;
  assert.equal((await w.get('/game/')).text, 'page game v1');
  assert.equal((await w.get('/game/engine.js')).text, 'engine game v1');
});

test('offline: back online, a commit replaces the snapshot with the new engine and manifest', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const first = await run(w);
  deploy(w, 'v2');
  const second = await run(w);
  assert.equal(second.got['/game/engine.js'], 'engine game v2', 'online: the network answers');
  assert.notEqual(second.snapshot.cache, first.snapshot.cache);
  assert.equal(await w.caches.has(first.snapshot.cache), false, 'the old snapshot is deleted');
  assert.deepEqual(Object.values(await offline(w)), ['page game v2', 'host v2', 'engine game v2', '{"game":"game","v":"v2"}']);
});

test('offline: a commit is one deploy, even when another tab loaded a newer manifest', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  // tab A starts on v1
  const since = Date.now();
  await sleep(2);
  for (const path of GAME) await w.get(path);
  // a deploy, and tab B loads the v2 page and manifest, but not the engine yet
  deploy(w, 'v2');
  await w.get('/game/');
  await w.get('/game/dist/manifest.json');
  // tab A reaches its first frame: every file is downloaded again, so the snapshot is all v2
  const snap = await w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json' });
  assert.equal(snap.manifests[SCOPE + 'game/dist/manifest.json'], sha('{"game":"game","v":"v2"}'));
  assert.deepEqual(Object.values(await offline(w)), ['page game v2', 'host v2', 'engine game v2', '{"game":"game","v":"v2"}']);
});

test('offline: other games kept in the snapshot are refreshed with the runtime they share', async () => {
  const w = makeWorker();
  deploy(w, 'v1', { game: 'doom' });
  deploy(w, 'v1', { game: 'tiles', runtime: false });
  await run(w, { game: 'doom' });
  // one deploy changes the runtime and both games; only tiles is played online
  deploy(w, 'v2', { game: 'doom' });
  deploy(w, 'v2', { game: 'tiles', runtime: false });
  const { snapshot } = await run(w, { game: 'tiles' });
  assert.equal(snapshot.manifests[SCOPE + 'doom/dist/manifest.json'], sha('{"game":"doom","v":"v2"}'));
  assert.deepEqual(Object.values(await offline(w, 'doom')), ['page doom v2', 'host v2', 'engine doom v2', '{"game":"doom","v":"v2"}']);
});

test('offline: a commit that cannot download every file keeps the old snapshot', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const since = Date.now();
  await sleep(2);
  for (const path of GAME) await w.get(path);
  const first = await w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json' });
  deploy(w, 'v2');
  const since2 = Date.now();
  await sleep(2);
  for (const path of GAME) await w.get(path);
  w.net.failing.add('/src/host.js');
  await assert.rejects(w.sw.commit({ since: since2, manifest: SCOPE + 'game/dist/manifest.json' }), /Failed to fetch/);
  assert.equal((await w.sw.currentSnapshot()).cache, first.cache);
  w.net.failing.clear();
  assert.deepEqual(Object.values(await offline(w)), ['page game v1', 'host v1', 'engine game v1', '{"game":"game","v":"v1"}']);
});

test('offline: two commits at once leave one snapshot', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const since = Date.now();
  await sleep(2);
  for (const path of GAME) await w.get(path);
  const [a, b] = await Promise.all([
    w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json' }, since + 10),
    w.sw.commit({ since, urls: GAME.map((p) => SCOPE + p.slice(1)), manifest: SCOPE + 'game/dist/manifest.json' }, since + 20),
  ]);
  assert.notEqual(a.cache, b.cache);
  const snapshots = (await w.caches.keys()).filter((n) => !/ (staging|meta) /.test(n));
  assert.deepEqual(snapshots, [b.cache]);
  assert.equal((await w.sw.currentSnapshot()).cache, b.cache);
});

test('offline: commit downloads what the page loaded before the worker controlled it, and skips no-store', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  w.set('/game/secret.json', '{"me":1}', { 'Cache-Control': 'private, no-store' });
  const since = Date.now();
  await sleep(2);
  // first visit: the page and host.js loaded before the worker was in control, so it never saw them
  await w.get('/game/engine.js');
  await w.get('/game/dist/manifest.json');
  await w.get('/game/secret.json');
  const snap = await w.sw.commit({ since, urls: [SCOPE + 'game/', SCOPE + 'src/host.js', 'https://cdn.test/x.js'], manifest: SCOPE + 'game/dist/manifest.json' });
  assert.equal(snap.files, 4);
  assert.ok(!w.net.fetched.includes('https://cdn.test/x.js'));
  w.net.online = false;
  assert.equal((await w.get('/game/')).text, 'page game v1');
  assert.equal((await w.get('/src/host.js')).text, 'host v1');
  await assert.rejects(w.get('/game/secret.json'), /Failed to fetch/);
});

test('offline: commit refuses a manifest this run did not load, and a version change starts afresh', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w);
  const since = Date.now();
  await sleep(2);
  await w.get('/game/');
  await w.get('/game/engine.js');
  await assert.rejects(w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json' }), /was not loaded by this run/);
  const snap = await w.sw.commit({ since, version: '2' });
  assert.equal(snap.files, 2, 'nothing carried over from the version "" snapshot');
  assert.equal(Object.keys(snap.manifests).length, 0);
});


test('offline: each tab keeps its own mode, so another tab cannot mix versions into a run', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  await run(w);
  deploy(w, 'v2');
  // tab A starts online on v2
  assert.equal((await w.get('/game/', { client: 'A' })).text, 'page game v2');
  assert.equal((await w.get('/src/host.js', { client: 'A' })).text, 'host v2');
  // tab B's navigation hits a network blip and starts offline, on v1
  w.net.failing.add('/game/');
  assert.equal((await w.get('/game/', { client: 'B' })).text, 'page game v1');
  w.net.failing.clear();
  // each run goes on from its own source
  assert.equal((await w.get('/game/engine.js', { client: 'A' })).text, 'engine game v2');
  assert.equal((await w.get('/game/dist/manifest.json', { client: 'A' })).text, '{"game":"game","v":"v2"}');
  assert.equal((await w.get('/game/engine.js', { client: 'B' })).text, 'engine game v1');
  assert.equal((await w.get('/game/dist/manifest.json', { client: 'B' })).text, '{"game":"game","v":"v1"}');
  // a page the worker never saw navigate (a hard reload bypasses it) is online: no stored files
  w.net.online = false;
  await assert.rejects(w.get('/game/engine.js', { client: 'reloaded' }), /Failed to fetch/);
});

test('offline: the workers a page starts, and theirs, follow the page', async () => {
  for (const noResultingId of [false, true]) {
    const w = makeWorker();
    deploy(w, 'v1');
    w.set('/src/io-worker.js', 'io v1');
    w.set('/game/wasm/doom.js', 'doom v1');
    const since = Date.now();
    await sleep(2);
    for (const path of GAME) await w.get(path);
    await w.get('/src/io-worker.js', { worker: 'io' });
    await w.get('/game/wasm/doom.js', { client: 'io', worker: 'pthread' });
    await w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json', client: 'tab1' });
    deploy(w, 'v2');
    w.set('/src/io-worker.js', 'io v2');
    w.set('/game/wasm/doom.js', 'doom v2');
    w.net.online = false;
    assert.equal((await w.get('/game/', { client: 'off' })).text, 'page game v1');
    w.net.online = true;   // back mid-start: the offline run's workers still use the snapshot
    assert.equal((await w.get('/src/io-worker.js', { client: 'off', worker: 'io2', noResultingId })).text, 'io v1');
    assert.equal((await w.get('/game/wasm/doom.js', { client: 'io2', worker: 'pthread2', noResultingId })).text, 'doom v1');
    assert.equal((await w.get('/game/engine.js', { client: 'pthread2' })).text, 'engine game v1', noResultingId ? 'no resultingClientId' : '');
    // Chromium: the modules a nested worker imports come with no client id; they follow the module importing them
    assert.equal((await w.get('/src/host.js', { client: '', referrer: SCOPE + 'game/wasm/doom.js' })).text, 'host v1');
    assert.equal((await w.get('/game/dist/manifest.json', { client: '', referrer: SCOPE + 'src/host.js' })).text, '{"game":"game","v":"v1"}');
    assert.equal((await w.get('/game/engine.js', { client: '', referrer: SCOPE + 'unknown.js' })).text, 'engine game v2', 'unknown: online');
  }
});

test('offline: a slow page the snapshot cannot answer still loads', async () => {
  const w = makeWorker();
  w.sw.config.navigationTimeoutMs = 30;
  deploy(w, 'v1');
  await run(w);
  w.set('/other/', 'other page');
  w.net.delayMs = 80;
  assert.equal((await w.get('/other/', { client: 'C' })).text, 'other page');
});

test('offline: a commit during an upload that changes the manifest is dropped', async () => {
  const w = makeWorker();
  deploy(w, 'v1');
  const since = Date.now();
  await sleep(2);
  for (const path of GAME) await w.get(path);
  let n = 0;
  const realGet = w.site.get.bind(w.site);
  w.site.get = (path) => (path === '/game/dist/manifest.json' && ++n > 1 ? { body: '{"v":"v2"}' } : realGet(path));
  await assert.rejects(w.sw.commit({ since, manifest: SCOPE + 'game/dist/manifest.json', client: 'tab1' }), /changed during the commit/);
  assert.equal(await w.sw.currentSnapshot(), null);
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
