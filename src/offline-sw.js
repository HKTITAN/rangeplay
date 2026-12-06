// rangeplay's offline service worker: lets a game that was played once start again with no network. Register it with
// registerOffline() from offline.js; it is a plain script (no imports) so every browser can run it.
//
// What it caches: the "shell" of a game, i.e. every same-origin GET in its scope that is not game data: the page, the
// runtime's modules, the engine (js and wasm), manifest.json and bootset.json. Game data stays the store's job: a
// request with a Range header, or for a content-addressed object (data/xx/<32 hex>), is never touched, so no byte of
// it is cached twice.
//
// How versions stay together:
// - Online, every request goes to the network first, so a deploy is picked up on the next online load. Each response
//   is also written to a staging cache, stamped with the time it arrived.
// - When the run reaches its first frame, the page calls commit() (offline.js). The worker then builds a new snapshot
//   cache from the previous snapshot plus everything this run staged since its navigation started, and only then points
//   the scope at it (one small pointer record) and deletes the old snapshot. A reader sees the old snapshot or the new
//   one, never half of each.
// - Offline (the network fetch fails), requests are answered from the current snapshot only. A game's page, engine and
//   manifest are written by the same run, so they always match: a run that loaded a new manifest but failed before its
//   first frame commits nothing, and the previous, consistent set stays in place.
// - The snapshot cache name carries the manifest's hash (sha-256 of its bytes) and a version the page can set: commit
//   with another `version` and the snapshot starts empty instead of building on the old one.
//
// Responses served from the cache carry the cross-origin isolation headers (added when a stored response lacks them),
// so crossOriginIsolated and SharedArrayBuffer work offline.

const PREFIX = 'rangeplay-offline-1';
const STAMP = 'x-rangeplay-staged';
const OBJECT_RE = /\/data\/[0-9a-f]{2}\/[0-9a-f]{32}$/;
const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const MAX_BYTES = 64 * 1048576;   // a response bigger than this is not a shell file: leave it to the HTTP cache

const scope = () => self.registration.scope;
const cacheNames = () => ({ staging: PREFIX + ' staging ' + scope(), meta: PREFIX + ' meta ' + scope() });
const POINTER = 'https://rangeplay.invalid/current';

// Which requests the worker answers. Everything else goes to the browser as if there were no worker.
function shouldHandle(request) {
  if (request.method !== 'GET') return false;
  if (request.headers.has('range')) return false;
  const url = new URL(request.url);
  if (url.origin !== new URL(scope()).origin || !url.href.startsWith(scope())) return false;
  if (OBJECT_RE.test(url.pathname)) return false;
  return true;
}

function cacheable(res) {
  if (!res || res.status !== 200 || (res.type !== 'basic' && res.type !== 'default')) return false;
  const length = Number(res.headers.get('content-length'));
  return !(length > MAX_BYTES);
}

// A copy of `res` that carries the isolation headers (a stored response may predate them) and none of ours.
async function isolate(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(ISOLATION)) if (!headers.has(k)) headers.set(k, v);
  headers.delete(STAMP);
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers });
}

async function stage(url, res, now = Date.now()) {
  const headers = new Headers(res.headers);
  headers.set(STAMP, String(now));
  const copy = new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers });
  await (await caches.open(cacheNames().staging)).put(url, copy);
}

async function currentSnapshot() {
  const hit = await (await caches.open(cacheNames().meta)).match(POINTER);
  return hit ? hit.json() : null;
}

async function lookup(request) {
  const meta = await currentSnapshot();
  if (!meta) return null;
  const snap = await caches.open(meta.cache);
  const url = request.url;
  let hit = await snap.match(url, { ignoreVary: true });
  // a page opened with another query string (?wad=1) is still the same page
  if (!hit && request.mode === 'navigate') hit = await snap.match(url, { ignoreVary: true, ignoreSearch: true });
  return hit || null;
}

// Network first; the cache only when the network fails.
async function respond(request, waitUntil = () => {}) {
  let res;
  try {
    res = await fetch(request);
  } catch (err) {
    const hit = await lookup(request);
    if (hit) return isolate(hit);
    throw err;
  }
  if (cacheable(res)) waitUntil(stage(request.url, res.clone()).catch(() => {}));
  return res;
}

async function sha256(res) {
  const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Makes what one run loaded the new snapshot. since: when its navigation started (ms since the epoch); urls: what
// the page loaded before this worker controlled it (the first visit), fetched now if they were not staged; manifest:
// the game's manifest URL, whose hash names the snapshot; version: snapshots of another version are not built on.
async function commit({ since, urls = [], manifest = null, version = '' }, now = Date.now()) {
  const { staging: stagingName, meta: metaName } = cacheNames();
  const staging = await caches.open(stagingName);
  const stampOf = (res) => Number(res?.headers.get(STAMP)) || 0;

  for (const url of urls) {
    let req;
    try {
      req = new Request(new URL(url, scope()).href);
    } catch {
      continue;
    }
    if (!shouldHandle(req) || stampOf(await staging.match(req.url)) >= since) continue;
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (cacheable(res)) await stage(req.url, res, now);
    } catch {}
  }

  const fresh = [];
  for (const req of await staging.keys()) {
    const res = await staging.match(req);
    const t = stampOf(res);
    if (t >= since) fresh.push([req.url, res]);
    else if (t < since - 3600_000) await staging.delete(req);   // left by a run that never started: drop it
  }
  if (!fresh.length) throw new Error('nothing was loaded through the service worker since ' + new Date(since).toISOString());
  const manifestUrl = manifest ? new URL(manifest, scope()).href : null;
  const manifestRes = manifestUrl && fresh.find(([url]) => url === manifestUrl)?.[1];
  if (manifestUrl && !manifestRes) throw new Error(manifestUrl + ' was not loaded by this run');
  const manifestHash = manifestRes ? await sha256(manifestRes.clone()) : null;

  const old = await currentSnapshot();
  const id = (manifestHash ? manifestHash.slice(0, 16) : 'shell') + '-' + now.toString(36);
  const name = PREFIX + ' ' + (version ? version + ' ' : '') + id + ' ' + scope();
  const snap = await caches.open(name);
  const manifests = {};
  if (old && old.version === version) {
    const prev = await caches.open(old.cache);
    for (const req of await prev.keys()) await snap.put(req, await prev.match(req));
    Object.assign(manifests, old.manifests);
  }
  for (const [url, res] of fresh) {
    await snap.put(url, res);
    await staging.delete(url);
  }
  if (manifestUrl) manifests[manifestUrl] = manifestHash;
  const meta = { cache: name, version, committedAt: now, since, manifests, files: (await snap.keys()).length };
  await (await caches.open(metaName)).put(POINTER, new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
  if (old && old.cache !== name) await caches.delete(old.cache);
  return meta;
}

// Removes every snapshot of this scope (the page's unregister()).
async function clear() {
  const mine = (await caches.keys()).filter((n) => n.startsWith(PREFIX + ' ') && n.endsWith(' ' + scope()));
  await Promise.all(mine.map((n) => caches.delete(n)));
}

self.rangeplayOffline = { PREFIX, STAMP, shouldHandle, cacheable, isolate, stage, lookup, respond, commit, clear, currentSnapshot };

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  // caches of an older layout of this worker are of no use to it
  const stale = (await caches.keys()).filter((n) => n.startsWith('rangeplay-offline-') && !n.startsWith(PREFIX + ' '));
  await Promise.all(stale.map((n) => caches.delete(n)));
  await self.clients.claim();
})()));
self.addEventListener('fetch', (event) => {
  if (!shouldHandle(event.request)) return;
  event.respondWith(respond(event.request, (p) => event.waitUntil(p)));
});
self.addEventListener('message', (event) => {
  const m = event.data || {};
  const reply = (body) => event.ports[0]?.postMessage(body);
  const run = m.type === 'rangeplay-offline:commit' ? commit(m)
    : m.type === 'rangeplay-offline:status' ? currentSnapshot()
    : m.type === 'rangeplay-offline:clear' ? clear().then(() => null)
    : null;
  if (!run) return;
  event.waitUntil(run.then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: e.message })));
});
