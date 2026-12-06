// Offline start (opt-in): a service worker keeps the page, the runtime, the engine and the manifest, so a game that was
// played once starts again with no network. Its data keeps coming from the persistent store, as always.
//
//   import { registerOffline } from 'rangeplay/offline';
//   const offline = await registerOffline();             // before start(), so the workers it starts are covered
//   const game = await start({ ..., onFirstFrame: () => offline.commit({ manifest: './dist/manifest.json' }).catch(console.warn) });
//
// commit() downloads the files this run loaded (and those already kept) again and makes them the set an offline start
// uses; call it once the game has drawn its first frame, so a run that failed half way never replaces a set that
// works. See offline-sw.js for how versions are kept together, and docs/deploying.md ("Offline start") for the one
// header the worker needs.
//
// Options: serviceWorker (URL of offline-sw.js; default: next to this module), scope (default: the deepest folder that
// holds both the page and the runtime), version (bump it to start every snapshot afresh), timeoutMs (how long to wait
// for the worker before starting without it; default 4000).
//
// It never throws: where service workers are missing (an insecure origin, a private window in some browsers) the
// handle says so in `supported` and its methods do nothing.

export function offlineScope(pageUrl, runtimeUrl) {
  const a = new URL('.', pageUrl), b = new URL('.', runtimeUrl);
  if (a.origin !== b.origin) return a.href;
  const pa = a.pathname.split('/'), pb = b.pathname.split('/');
  let i = 0;
  while (i < pa.length - 1 && i < pb.length - 1 && pa[i] === pb[i]) i++;
  return a.origin + pa.slice(0, i).join('/') + '/';
}

export async function registerOffline(opts = {}) {
  const here = import.meta.url;
  const swUrl = new URL(opts.serviceWorker || './offline-sw.js', opts.serviceWorker ? location.href : here).href;
  const scope = opts.scope ? new URL(opts.scope, location.href).href : offlineScope(location.href, here);
  const version = String(opts.version || '');
  const sw = globalThis.navigator?.serviceWorker;
  const off = (reason) => ({
    supported: false, reason, scope, serviceWorker: swUrl,
    commit: async () => null, status: async () => null, unregister: async () => false,
  });
  if (!sw || !globalThis.isSecureContext) return off('service workers are not available here');

  let registration;
  try {
    registration = await sw.register(swUrl, { scope, updateViaCache: 'none' });
  } catch (e) {
    return off('registration failed: ' + e.message);
  }
  // Wait until the worker controls this page: workers started after that are covered too. An active worker that does
  // not control the page (a hard reload bypasses it) will not take it over: start without waiting.
  const controlled = sw.controller ? true : registration.active ? false : await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), opts.timeoutMs ?? 4000);
    sw.addEventListener('controllerchange', () => {
      clearTimeout(timer);
      resolve(true);
    }, { once: true });
  });

  const ask = (message) => new Promise((resolve, reject) => {
    const target = sw.controller || registration.active;
    if (!target) return resolve(null);
    const ch = new MessageChannel();
    ch.port1.onmessage = ({ data }) => (data.ok ? resolve(data.result) : reject(new Error(data.error)));
    target.postMessage(message, [ch.port2]);
  });

  return {
    supported: true,
    controlled,
    scope: registration.scope,
    serviceWorker: swUrl,
    // Resolves with { committed: true, cache, committedAt, manifests: { url: sha256 }, files }, or { committed: false,
    // reason } after an offline start. Rejects when a download fails: the previous snapshot then stays.
    commit: ({ manifest = null } = {}) => {
      const urls = [location.href, ...performance.getEntriesByType('resource').map((e) => e.name)]
        .filter((u) => u.startsWith(registration.scope));
      return ask({
        type: 'rangeplay-offline:commit',
        since: Math.floor(performance.timeOrigin),
        urls,
        manifest: manifest && new URL(manifest, location.href).href,
        version,
      });
    },
    // The current snapshot, or null before the first commit.
    status: () => ask({ type: 'rangeplay-offline:status' }),
    // Deletes the snapshots and removes the worker.
    unregister: async () => {
      await ask({ type: 'rangeplay-offline:clear' }).catch(() => {});
      return registration.unregister();
    },
  };
}
