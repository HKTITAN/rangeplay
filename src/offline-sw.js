// rangeplay's offline service worker: lets a game that was played once start again with no network. Register it with
// registerOffline() from offline.js; it is a plain script (no imports) so every browser can run it.
//
// What it keeps: the "shell" of a game, i.e. same-origin GETs in its scope that are not game data: the page, the
// runtime's modules, the engine (js and wasm), manifest.json and bootset.json. Game data stays the store's job: a
// request with a Range header, or for a content-addressed object (data/xx/<32 hex>), is never touched, so no byte of
// it is kept twice. Neither is anything sent or answered with Cache-Control no-store or private.
//
// How versions stay together:
// - One run, one source. A page's navigation decides for that page and the workers it starts: if the network answers
//   it, the whole run uses the network and never falls back to stored files (a run that half fails fails, as it would
//   without the worker); if the network fails (or says nothing for navigationTimeoutMs while the snapshot holds the
//   page), the whole run is served from the snapshot. A run never mixes stored files with downloaded ones, and runs in
//   other tabs do not change its mind.
// - The snapshot is one deploy. When an online run reaches its first frame the page calls commit() (offline.js). The
//   worker then downloads every file of the new snapshot again, at once: the files this run loaded plus those of the
//   previous snapshot (other games on the same site, which share the runtime), and keeps the result only if every
//   download succeeded. It writes the new snapshot to a cache of its own, then points the scope at it (one small
//   record) and deletes the old one, so a reader sees the old set or the new set, never half of each.
// - The snapshot's cache name carries the SHA-256 of the committed manifest, and the snapshot record lists the hash of
//   every manifest in it. A commit with another `version` does not build on the old snapshot.
// - Back online, the next navigation uses the network again, and that run's commit replaces the snapshot.
//
// Responses served from the snapshot carry the cross-origin isolation headers (added when a stored response lacks
// them), so crossOriginIsolated and SharedArrayBuffer work offline.

const PREFIX = 'rangeplay-offline-1';
const STAMP = 'x-rangeplay-staged';
const OBJECT_RE = /\/data\/[0-9a-f]{2}\/[0-9a-f]{32}$/;
const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const config = {
  maxBytes: 64 * 1048576,      // a bigger response is not a shell file: leave it to the HTTP cache
  navigationTimeoutMs: 6000,   // a network that says nothing this long counts as offline (when there is a snapshot)
  commitConcurrency: 6,
};

const scope = () => self.registration.scope;
const names = () => ({ staging: PREFIX + ' staging ' + scope(), meta: PREFIX + ' meta ' + scope() });
const POINTER = 'https://rangeplay.invalid/current';
const MODE = 'https://rangeplay.invalid/mode';

const noStore = (cc) => /\b(no-store|private)\b/i.test(cc || '');

// Which requests the worker answers. Everything else goes to the browser as if there were no worker.
function shouldHandle(request) {
  if (request.method !== 'GET') return false;
  if (request.headers.has('range') || request.cache === 'no-store' || noStore(request.headers.get('cache-control'))) return false;
  const url = new URL(request.url);
  if (url.origin !== new URL(scope()).origin || !url.href.startsWith(scope())) return false;
  return !OBJECT_RE.test(url.pathname);
}

function cacheable(res) {
  if (!res || res.status !== 200 || (res.type !== 'basic' && res.type !== 'default')) return false;
  if (noStore(res.headers.get('cache-control'))) return false;
  return !(Number(res.headers.get('content-length')) > config.maxBytes);
}

// A copy of a stored response with the isolation headers (it may predate them) and none of ours. The stored body is
// already decoded, so the encoding and length headers would be wrong.
async function isolate(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(ISOLATION)) if (!headers.has(k)) headers.set(k, v);
  for (const k of [STAMP, 'content-encoding', 'content-length']) headers.delete(k);
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers });
}

// Staging remembers which URLs a run loaded, and when; commit() downloads them again, so no body is kept here.
async function stage(url, now = Date.now()) {
  await (await caches.open(names().staging)).put(url, new Response('', { headers: { [STAMP]: String(now) } }));
}

async function readMeta(key) {
  const hit = await (await caches.open(names().meta)).match(key);
  return hit ? hit.json() : null;
}
async function writeMeta(key, value) {
  await (await caches.open(names().meta)).put(key, new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } }));
}
const currentSnapshot = () => readMeta(POINTER);

// Online or offline, per run. A page's navigation decides for that page (its client id); a worker it starts inherits
// the decision, and so do that worker's workers. A client the worker knows nothing about (a page that loaded around
// it, after a hard reload) is online: network only, no fallback. Kept in the cache too: the browser stops idle workers.
let modes = null;              // client id -> { offline, at }
// URL -> whether it was last served offline. Some requests carry no usable client id: a worker's own requests when the
// browser gave its script request no resultingClientId, and (Chromium) every request of a worker started by a worker.
// Those follow the worker's script URL, or the module that imports them (the referrer).
const served = new Map();
async function loadModes() {
  modes ??= new Map(Object.entries((await readMeta(MODE)) || {}));
  return modes;
}
async function setMode(id, offline) {
  if (!id) return;
  const m = await loadModes();
  if (m.get(id)?.offline === offline) return;
  const now = Date.now();
  for (const [k, v] of m) if (now - v.at > 2 * 86400_000) m.delete(k);   // pages long closed
  m.set(id, { offline, at: now });
  await writeMeta(MODE, Object.fromEntries(m));
}
async function isOffline(id) {
  if (!id) return false;
  const known = (await loadModes()).get(id);
  if (known) return known.offline;
  if (served.size) {
    const client = await self.clients?.get(id);
    if (client && served.has(client.url)) {
      const offline = served.get(client.url);
      await setMode(id, offline);
      return offline;
    }
  }
  return false;
}

async function lookup(request, meta) {
  meta ??= await currentSnapshot();
  if (!meta) return null;
  const snap = await caches.open(meta.cache);
  const url = request.url;
  let hit = await snap.match(url, { ignoreVary: true });
  if (!hit && request.mode === 'navigate') {
    // the same page with another query string (?wad=1), or without the slash the server would have redirected to
    hit = await snap.match(url, { ignoreVary: true, ignoreSearch: true });
    const u = new URL(url);
    if (!hit && !u.pathname.endsWith('/')) {
      u.pathname += '/';
      hit = await snap.match(u.href, { ignoreVary: true, ignoreSearch: true });
    }
  }
  return hit || null;
}

function fetchWithin(request, ms) {
  if (!ms) return fetch(request);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('no answer in ' + ms + ' ms')), ms);
  return fetch(request, { signal: abort.signal }).finally(() => clearTimeout(timer));
}

// ids: the fetch event's clientId (who asks) and resultingClientId (the page or worker the request creates).
async function respond(request, waitUntil = () => {}, { clientId = '', resultingClientId = '' } = {}) {
  if (request.mode === 'navigate') {
    const meta = await currentSnapshot();
    const stored = await lookup(request, meta);
    let res;
    try {
      // a network that says nothing for a while counts as offline, but only when the snapshot can answer instead
      res = await fetchWithin(request, stored ? config.navigationTimeoutMs : 0);
    } catch (err) {
      if (!stored) throw err;
      await setMode(resultingClientId, true);
      served.set(request.url, true);
      return isolate(stored);
    }
    await setMode(resultingClientId, false);
    served.set(request.url, false);
    if (cacheable(res)) waitUntil(stage(request.url).catch(() => {}));
    return res;
  }
  const offline = clientId ? await isOffline(clientId) : served.get(request.referrer) === true;
  served.set(request.url, offline);
  if (request.destination === 'worker' && resultingClientId) await setMode(resultingClientId, offline);
  if (offline) {
    const hit = await lookup(request);
    return hit ? isolate(hit) : fetch(request);
  }
  const res = await fetch(request);   // online run: no fallback, so it never mixes versions
  if (cacheable(res)) waitUntil(stage(request.url).catch(() => {}));
  return res;
}

async function sha256(res) {
  const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

// Commits run one at a time: two at once would both build on the same old snapshot.
let queue = Promise.resolve();
function commit(args, now) {
  const run = queue.then(() => commitNow(args, now));
  queue = run.catch(() => {});
  return run;
}

// since: when the committing page's navigation started (ms since the epoch); urls: what the page loaded, including
// what it loaded before this worker controlled it (the first visit); manifest: the game's manifest URL, whose hash
// names the snapshot; version: snapshots of another version are not built on.
// Resolves with { committed: true, ...snapshot }, or { committed: false, reason } when this run started offline.
async function commitNow({ since, urls = [], manifest = null, version = '', client = '' }, now = Date.now()) {
  if (await isOffline(client)) return { committed: false, reason: 'this run started offline: there is nothing newer to keep' };
  const staging = await caches.open(names().staging);
  const stamped = [];
  for (const req of await staging.keys()) {
    const t = Number((await staging.match(req))?.headers.get(STAMP)) || 0;
    if (t >= since) stamped.push(req);
    else if (t < since - 3600_000) await staging.delete(req);   // left by a run that never started: drop it
  }
  const ours = new Set();
  for (const u of [...urls, ...stamped.map((r) => r.url)]) {
    try {
      const req = new Request(new URL(u, scope()).href);
      if (shouldHandle(req)) ours.add(req.url);
    } catch {}
  }
  const manifestUrl = manifest ? new URL(manifest, scope()).href : null;
  if (manifestUrl && !ours.has(manifestUrl)) throw new Error(manifestUrl + ' was not loaded by this run');
  if (!ours.size) throw new Error('nothing was loaded in this scope since ' + new Date(since).toISOString());

  const old = await currentSnapshot();
  const carried = new Set();
  if (old && old.version === version) {
    for (const req of await (await caches.open(old.cache)).keys()) if (!ours.has(req.url)) carried.add(req.url);
  }
  // Every file again, now: the snapshot is one deploy. A network error keeps the old snapshot.
  const all = [...ours, ...carried];
  const got = await mapLimit(all, config.commitConcurrency, async (url) => {
    const res = await fetch(url, { cache: 'no-cache' });
    return cacheable(res) ? res : null;   // gone from the site, or not to be stored: left out
  });

  const kept = all.map((url, i) => [url, got[i]]).filter(([, res]) => res);
  const manifests = {};
  for (const [url, res] of kept) {
    if (url === manifestUrl || (old?.manifests && url in old.manifests && old.version === version)) manifests[url] = await sha256(res.clone());
  }
  if (manifestUrl && !manifests[manifestUrl]) throw new Error(manifestUrl + ' could not be downloaded again');
  // A deploy uploaded file by file (manifest last) while we downloaded: the files may straddle two versions.
  for (const url of Object.keys(manifests)) {
    const again = await fetch(url, { cache: 'no-cache' });
    if (!cacheable(again) || (await sha256(again)) !== manifests[url]) throw new Error(url + ' changed during the commit: try again later');
  }
  const id = (manifestUrl ? manifests[manifestUrl].slice(0, 16) : 'shell') + '-' + now.toString(36);
  const name = PREFIX + ' ' + (version ? version + ' ' : '') + id + ' ' + scope();
  const snap = await caches.open(name);
  for (const [url, res] of kept) await snap.put(url, res);
  const meta = { cache: name, version, committedAt: now, since, manifests, files: kept.length };
  await writeMeta(POINTER, meta);
  for (const req of stamped) await staging.delete(req);
  await collect(name);
  return { committed: true, ...meta };
}

// Deletes this scope's snapshots other than `keep`.
async function collect(keep) {
  const { staging, meta } = names();
  const stale = (await caches.keys()).filter((n) => n.startsWith(PREFIX + ' ') && n.endsWith(' ' + scope()) && n !== staging && n !== meta && n !== keep);
  await Promise.all(stale.map((n) => caches.delete(n)));
}

// Removes every snapshot of this scope (the page's unregister()).
async function clear() {
  await collect(null);
  await Promise.all(Object.values(names()).map((n) => caches.delete(n)));
  modes = null;
  served.clear();
}

self.rangeplayOffline = { PREFIX, config, shouldHandle, cacheable, isolate, lookup, respond, commit, clear, currentSnapshot, isOffline };

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  // caches of an older layout of this worker are of no use to it
  const stale = (await caches.keys()).filter((n) => n.startsWith('rangeplay-offline-') && !n.startsWith(PREFIX + ' '));
  await Promise.all(stale.map((n) => caches.delete(n)));
  await self.clients.claim();
})()));
self.addEventListener('fetch', (event) => {
  if (!shouldHandle(event.request)) return;
  event.respondWith(respond(event.request, (p) => event.waitUntil(p), event));
});
self.addEventListener('message', (event) => {
  const m = event.data || {};
  const reply = (body) => event.ports[0]?.postMessage(body);
  const run = m.type === 'rangeplay-offline:commit' ? commit({ ...m, client: event.source?.id || '' })
    : m.type === 'rangeplay-offline:status' ? currentSnapshot()
    : m.type === 'rangeplay-offline:clear' ? clear().then(() => null)
    : null;
  if (!run) return;
  event.waitUntil(run.then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: e.message })));
});
