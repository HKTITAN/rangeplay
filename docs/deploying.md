# Deploying

rangeplay needs a static host that serves byte ranges, which almost every host and CDN does. Two things need
configuring: headers and caching.

## Headers

The page needs **cross-origin isolation**, or browsers turn SharedArrayBuffer off:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Under `require-corp`, every resource the page loads must allow it. Same-origin resources get
`Cross-Origin-Resource-Policy: same-origin`; resources from another origin need `cross-origin` (or CORS). Third-party
scripts, fonts, iframes and analytics that do not send these headers stop loading. Check them first.
`Cross-Origin-Embedder-Policy: credentialless` is a softer alternative, supported in Chromium and Firefox.

The data objects (`data/xx/<hash>`) should be served:

```
Cache-Control: public, max-age=31536000, immutable
Content-Type: application/octet-stream
```

They never change, so they can be cached for a year and need no invalidation on deploy. `application/octet-stream`
keeps CDNs from compressing them on the fly. Compressing a response breaks byte ranges, because a range then counts
bytes of the compressed body.

`rangeplay headers <target>` prints both sets of headers for Cloudflare Pages, Netlify, nginx, Caddy or Vercel:

```bash
npx rangeplay headers cloudflare --data-prefix /game/
```

`--data-prefix` is the URL path of the folder that holds `manifest.json`.

## Checking a deployment

Before you upload, check the folder. Every object must exist, have its size and hash to its own name:

```bash
npx rangeplay verify dist
```

After you deploy, ask the host:

```bash
npx rangeplay doctor https://example.com/game/
```

`doctor` loads the page and checks the isolation headers, finds the manifest (next to the page, or in `dist/`; pass
`--manifest <url>` otherwise), then samples objects with Range requests. It fails a deployment whose objects are
missing, answer with an HTML fallback page, ignore ranges (`200` instead of `206`), report another size, are compressed
on the fly, or live on another origin without CORS. It warns about objects not cached as immutable, a manifest cached
for long, and a boot set recorded against files that are gone. It downloads the smallest object whole to check that
its bytes hash to its name, and it exits with status 1 when something blocks the game, so it fits in a deploy
pipeline.

By hand, the same two key checks:

```bash
curl -sI https://example.com/game/ | grep -i cross-origin
```

```bash
curl -s -o /dev/null -D - -H "Range: bytes=0-99" https://example.com/game/data/ab/ab12...
```

The first should show both isolation headers. The second should answer `206 Partial Content` with
`Content-Range: bytes 0-99/<size>` and the immutable `Cache-Control`. A `200` means the host ignores ranges. The
runtime copes, but every read then downloads the file from its start.

Players can check their own browser at `examples/check/` (on the demo site: `/examples/check/`): shared memory, the
on-device cache, WebGPU and its adapter, and the network path to a game's data (`?manifest=<url>`), with a report they
can paste into a bug report.

## Many small files

If `rangeplay inspect dist/manifest.json` reports hundreds of files under 64 KB, pack with `--pack-small 64k`. They go
into packs of a few MB, so a start-up that reads hundreds of them costs a handful of requests, and the host stores a
handful of objects instead of thousands (some hosts limit the number of files in a deployment). Add
`--order bootset.json` to lay the packs out in the order the engine reads them. See "Packs for small files" in
[architecture.md](architecture.md) for the trade-off.

## Compressing the data

Pack with `--compress` and the objects are stored as independently deflated 64 KB blocks (manifest format 3, see
[protocol.md](protocol.md)): the game crosses the network at about half its size, and a range read still fetches only
the blocks it covers. `--compress-block` changes the block size (a power of two, at least `--block-size`). Blocks that
do not shrink are stored as they are, and files that do not shrink at all keep plain objects.

Do not let the host compress `data/` on the fly instead (`Content-Encoding: gzip` or `br`): byte ranges then count
bytes of the compressed response, not of the file, and `rangeplay doctor` reports it as a failure. Objects packed with
`--compress` are already small; serve them as `application/octet-stream` like any other object.

Format 3 needs a runtime that reads it: older runtimes refuse the manifest rather than misread it. `rangeplay verify` and `mirror` inflate every block
and check the result against the content hash, so they catch a damaged block as well as a damaged object.

## Data on another origin

To serve the objects from a CDN domain other than the page's, the CDN must answer CORS: `Access-Control-Allow-Origin`
(your page's origin, or `*`), `Access-Control-Allow-Headers: Range`,
`Access-Control-Expose-Headers: Content-Range, Content-Length`. The runtime fetches objects with CORS, which
`require-corp` accepts; `Cross-Origin-Resource-Policy: cross-origin` does no harm. Without exposed headers the runtime
cannot check `Content-Range`. It still works, but cannot detect a misbehaving cache.

Pack with `--data-url https://cdn.example.com/my-game/data/` (it sets `dataPath` in the manifest) and upload
`dist/data/` there. `rangeplay serve --cross-origin` sends these headers for
local testing.

## Throughput

A CDN on HTTP/2 or HTTP/3 multiplexes every request over one connection. Over HTTP/1.1, browsers open at most six
connections per host, which caps how many reads and prefetches run at once. The dev server is HTTP/1.1, so the
demo's numbers are conservative.

Some hosts limit the speed of each stream rather than of the connection. Then the number of requests in flight sets
the throughput, so raise `hintConcurrency`, `bootConcurrency` and `speculativeConcurrency` (`start({ io: { ... } })`)
and lower `demandSliceBytes`. Measure with the stats from `onStats`: `bytesFetched` over time, `fetchesActive`, and
`waitMs / readsWaited` for how long engine threads wait.

## Updating

Run `rangeplay pack` into the same output folder. Only new or changed files produce new objects. Upload the new
objects first and `manifest.json` last. Keep old objects for a while: players who loaded the old manifest are still
reading them.

Give `manifest.json` (and `bootset.json`) a short cache lifetime, or `no-cache`, since they are the only files whose
contents change at the same URL.

## Offline start

The game's data stays on the player's device (the persistent store), but without help the browser still needs the
network to load the page, the runtime, the engine and the manifest. Opt in to a service worker that keeps those, and a
game played once starts again with no network:

```js
import { start } from 'rangeplay/host';
import { registerOffline } from 'rangeplay/offline';

const offline = await registerOffline();   // before start(): the workers it starts must be covered too
const game = await start({
  // ...
  onFirstFrame: () => offline.commit({ manifest: './dist/manifest.json' }).catch(console.warn),
});
```

The worker is `src/offline-sw.js`. What it does:

- **One run, one source.** A page's navigation decides for that page and the workers it starts. If the network
  answers it, the whole run uses the network and never falls back to stored files, so a deploy is picked up at once
  and a run on a flaky network fails as it would without the worker, instead of running a stored engine against a
  downloaded manifest. If the network fails (or says nothing for 6 s while the snapshot holds the page), the whole run
  is served from the snapshot, even if the network comes back half way. Each tab decides for itself.
- **`commit()` takes a snapshot of one deploy.** Call it once the game has drawn its first frame. The worker downloads
  every file of the new snapshot again, at once: what this run loaded, plus what the previous snapshot held (other games
  on the site, which share the runtime). Only if every download succeeds does it switch to the new snapshot, in one
  step, and delete the old one; otherwise the old one stays. The snapshot's cache name carries the SHA-256 of the
  manifest it was committed with, and `await offline.status()` lists the hash of every manifest in it.
- **Game data is never touched.** Requests with a `Range` header and content-addressed objects (`data/xx/<hash>`) go
  straight to the network and the store, so nothing is stored twice. Neither is anything sent or answered with
  `Cache-Control: no-store` or `private`.
- Responses from the snapshot carry `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy` and
  `Cross-Origin-Resource-Policy` (added if a stored response lacks them), so the page stays cross-origin isolated
  offline.

Its scope is, by default, the deepest folder that holds both the page and the runtime (on the demo site, `/`), because
the runtime's workers must be covered too. A service worker may only control its own folder unless the host allows
more, so serve `offline-sw.js` with:

```
Service-Worker-Allowed: /
```

(or the scope itself), and `Cache-Control: no-cache` so an update of the worker is found at once. `rangeplay serve`
sends both; `vercel.json` in this repository shows the Vercel configuration. Alternatively copy `offline-sw.js` to the
scope's folder and pass `registerOffline({ serviceWorker: '/offline-sw.js' })`.

Options: `serviceWorker`, `scope`, `version` (snapshots of another version are not built on: change it to start the
offline set afresh, for instance after changing the runtime's protocol), `timeoutMs` (how long to wait for the worker
before starting without it, default 4 s). `offline.unregister()` deletes the snapshots and removes the worker.
`registerOffline()` never throws: on an insecure origin or a browser without service workers it returns a handle with
`supported: false` whose methods do nothing.

The worker keeps whatever same-origin files in its scope a run loads, so keep other applications out of it (or pass a
narrower `scope`). A commit's snapshot is whatever the host served at that moment: upload a deploy completely, with
`manifest.json` last, before players load it.

Workers started by other workers (tile-world's streamer, say) are matched to their run through the referrer of their
requests, so a page served with `Referrer-Policy: no-referrer` or `strict-origin` cannot start them offline; the
default policy works.

`rangeplay doctor <page>` reports whether the page registers the worker, and warns when the worker cannot control the
runtime (no `Service-Worker-Allowed`) or does not load.

## Moving or archiving a game

```bash
npx rangeplay mirror https://example.com/game/dist/manifest.json --out ./game-copy
```

`mirror` downloads a published game, object by object, and checks each one against its name (and each file in a
pack against its hash) before keeping it. An interrupted mirror resumes where it stopped, and nothing that fails a
check is kept. It also copies `bootset.json` when one sits next to the manifest. It writes `manifest.json` last, only
when every object checks out, so an unfinished copy never looks finished. Upload the folder to the new host, or serve
it locally with `rangeplay serve`.
