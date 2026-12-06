// `rangeplay verify <dist | manifest URL>` and `rangeplay mirror <manifest URL> --out <dir>`.
//
// Objects are named after the SHA-256 of their bytes, so checking a copy of a game needs no checksum file: every
// object must exist, have the size the manifest gives, and hash to its own name. Packs are also checked file by file.
// A compressed object (format 3) is inflated block by block: every block must inflate to its size, and the whole to
// the content hash of the file or pack it holds, so a block that would not decode is named.
//
// verify on a directory reads the objects from disk: run it before you upload a dist, to catch a copy cut short. On a
// URL it downloads every object and checks it as it arrives, which is what players will get. mirror does the same and
// keeps the bytes: a verified copy of a published game, to move it to another host or keep it offline. It resumes
// where it stopped, never keeps an object that fails its check, and writes manifest.json last, so a mirror that is not
// finished never looks finished.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { FileTable, objectPath } from '../src/shared/manifest.js';

const HASH_RE = /^[0-9a-f]{32}$/;
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sizeOf(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}

function hashStream(stream, h = createHash('sha256'), check = null) {
  return new Promise((resolve, reject) => {
    stream.on('data', (d) => {
      h.update(d);
      check?.update(d);
    }).on('error', reject).on('end', () => resolve(h));
  });
}

// For a pack: the files it holds, as [path, offset, size, hash].
function packMembers(files) {
  const members = new Map();
  for (let id = 0; id < files.count; id++) {
    if (!files.packed(id)) continue;
    const sid = files.sid(id);
    if (!members.has(sid)) members.set(sid, []);
    members.get(sid).push([files.path(id), files.base(id), files.size(id), files.hash(id)]);
  }
  return members;
}

// Checks what an object holds as its stored bytes stream past, in order: a compressed object's blocks, inflated one at
// a time, against its content hash (naming the first block that is wrong), and a pack's files. Only packs, which
// --pack-max keeps small, are held in memory. null for an object that is neither.
function contentCheck(files, o, members = []) {
  if (!o.content && !members.length) return null;
  const sid = o.sid, n = o.content ? Math.ceil(files.size(sid) / files.zBlockSize) : 0;
  const h = createHash('sha256'), kept = members.length ? [] : null;
  let k = 0, block = null, parts = [], have = 0, error = null;
  const take = (content) => {
    h.update(content);
    kept?.push(content);
  };
  return {
    update(chunk) {
      if (error) return;
      if (!o.content) return kept.push(Buffer.from(chunk));
      while (chunk.length && !error) {
        if (k >= n) return void (error = 'longer than its blocks');
        block ||= files.zBlock(sid, k);
        const want = block.end - block.start - have, piece = chunk.subarray(0, want);
        parts.push(Buffer.from(piece));
        have += piece.length;
        chunk = chunk.subarray(piece.length);
        if (have < block.end - block.start) break;
        const stored = Buffer.concat(parts);
        let content;
        try {
          if (block.raw) content = stored;
          else {
            // DecompressionStream, which players use, refuses bytes after the end of the stream: so does verify
            const r = inflateRawSync(stored, { maxOutputLength: block.size, info: true });
            content = r.buffer;
            if (r.engine.bytesWritten !== stored.length) {
              error = `compressed block ${k} has ${stored.length - r.engine.bytesWritten} bytes after the end of its stream`;
              break;
            }
          }
        } catch (e) {
          error = `compressed block ${k} does not inflate (${e.code || e.message})`;
          break;
        }
        if (content.length !== block.size) error = `compressed block ${k} inflates to ${content.length} bytes, not ${block.size}`;
        else take(content);
        k++, block = null, parts = [], have = 0;
      }
    },
    // What is wrong, or null.
    result() {
      if (error) return error;
      if (o.content) {
        if (k !== n) return 'ends inside compressed block ' + k;
        if (h.digest('hex').slice(0, 32) !== o.content) return 'its content does not match ' + o.content;
      }
      const bad = kept && checkMembers(Buffer.concat(kept), members);
      return bad ? 'packed file ' + bad + ' does not match' : null;
    },
  };
}

// Streams a file through a hash (and a content check): [hash hex, what the check found wrong or null].
async function checkFile(path, check) {
  const h = await hashStream(createReadStream(path), createHash('sha256'), check);
  return [h.digest('hex').slice(0, 32), check ? check.result() : null];
}

function checkMembers(body, members = []) {
  for (const [path, at, size, hash] of members) {
    if (createHash('sha256').update(body.subarray(at, at + size)).digest('hex').slice(0, 32) !== hash) return path;
  }
  return null;
}

// Runs fn over items, `concurrency` at a time.
async function each(items, concurrency, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

function progress(log, total, totalBytes) {
  let done = 0, bytes = 0, last = 0;
  return (n) => {
    done++;
    bytes += n;
    const t = Date.now();
    if (done === total || t - last > 2000) {
      last = t;
      log(`  ${done}/${total} objects, ${mb(bytes)} of ${mb(totalBytes)}`);
    }
  };
}

// ---- a dist on disk ---------------------------------------------------------------------------------------------------

export async function verifyDir({ dist, concurrency = 4, log = () => {} }) {
  const files = new FileTable(JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8')));
  const objects = files.objectList(), members = packMembers(files);
  const dataDir = join(dist, files.json.dataPath && !/^[a-z]+:/i.test(files.json.dataPath) ? files.json.dataPath : 'data');
  const report = { objects: objects.length, bytes: 0, missing: [], corrupt: [], unused: 0, unusedBytes: 0 };
  const tick = progress(log, objects.length, files.downloadBytes());
  await each(objects, concurrency, async (o) => {
    const path = join(dataDir, ...objectPath(o.hash).split('/'));
    const size = await sizeOf(path);
    if (size < 0) report.missing.push(o.hash);
    else if (size !== o.size) report.corrupt.push(`${o.hash}: ${size} bytes, the manifest says ${o.size}`);
    else {
      const [hash, bad] = await checkFile(path, contentCheck(files, o, members.get(o.sid)));
      const what = `${o.hash} (${o.pack >= 0 ? 'pack ' + o.pack : files.path(o.sid)}${o.content ? ', compressed' : ''})`;
      if (hash !== o.hash) report.corrupt.push(what + ': its bytes do not match its name');
      else if (bad) report.corrupt.push(what + ': ' + bad);
    }
    report.bytes += Math.max(0, size);
    tick(Math.max(0, size));
  });
  // Objects the manifest does not use: earlier versions (safe to delete once no player runs them).
  const used = new Set(objects.map((o) => o.hash));
  for (const d of await readdir(dataDir).catch(() => [])) {
    for (const f of await readdir(join(dataDir, d)).catch(() => [])) {
      if (HASH_RE.test(f) && !used.has(f)) {
        report.unused++;
        report.unusedBytes += Math.max(0, await sizeOf(join(dataDir, d, f)));
      }
    }
  }
  report.ok = !report.missing.length && !report.corrupt.length;
  return report;
}

// ---- a published game ---------------------------------------------------------------------------------------------------

// Downloads one object, checking it as it arrives. With dest, keeps it: resumes from dest + '.partial', and renames it
// into place only once it checks out. Retries transient failures, resuming after the bytes already received.
// `check()` makes a contentCheck for the object (or null): packs and compressed objects are checked as they stream.
async function fetchObject({ url, size, hash, check = () => null, dest, fetchImpl, retries = 4 }) {
  if (dest && (await sizeOf(dest)) === size) {
    const [h, bad] = await checkFile(dest, check());
    if (h === hash && !bad) return { skipped: true, bytes: 0 };
    await rm(dest, { force: true });
  }
  const partial = dest ? dest + '.partial' : null;
  if (dest) await mkdir(join(dest, '..'), { recursive: true });
  if (size === 0) {   // nothing to download (an empty file's object)
    if (createHash('sha256').digest('hex').slice(0, 32) !== hash) throw Object.assign(new Error('bytes do not match the object name'), { fatal: true });
    if (dest) await writeFile(dest, '');
    return { skipped: false, bytes: 0 };
  }
  for (let attempt = 0; ; attempt++) {
    let have = partial ? Math.max(0, await sizeOf(partial)) : 0;
    if (have > size) {
      await rm(partial, { force: true });
      have = 0;
    }
    const h = createHash('sha256'), c = check();
    if (have) await hashStream(createReadStream(partial), h, c);
    let received = 0, fh = null;
    try {
      if (have < size) {
        const res = await fetchImpl(url, { headers: { Range: `bytes=${have}-${size - 1}` } });
        if (res.status === 404) throw Object.assign(new Error('HTTP 404 (missing)'), { fatal: true, missing: true });
        if (res.status !== 206 && res.status !== 200) throw new Error('HTTP ' + res.status);
        if (/^text\/html\b/i.test(res.headers.get('content-type') || '')) throw Object.assign(new Error('answered with an HTML page'), { fatal: true });
        let skip = 0;
        if (res.status === 200) skip = have;   // the host ignored the range: skip what we have
        else {
          const cr = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') || '');
          if (cr && Number(cr[1]) !== have) throw new Error('asked for bytes from ' + have + ', got ' + cr[0]);
          if (cr && cr[3] !== '*' && Number(cr[3]) !== size) throw Object.assign(new Error(`is ${cr[3]} bytes, the manifest says ${size}`), { fatal: true });
        }
        if (partial) fh = await open(partial, have ? 'a' : 'w');
        for await (let chunk of res.body) {
          if (skip) {
            const d = Math.min(skip, chunk.length);
            skip -= d;
            chunk = chunk.subarray(d);
          }
          if (!chunk.length) continue;
          if (have + received + chunk.length > size) throw Object.assign(new Error('longer than the manifest says'), { fatal: true });
          h.update(chunk);
          c?.update(chunk);
          if (fh) await fh.write(chunk);
          received += chunk.length;
        }
        await fh?.close();
        fh = null;
        if (have + received !== size) throw new Error(`body ended after ${have + received} of ${size} bytes`);
      }
      if (h.digest('hex').slice(0, 32) !== hash) {
        if (partial) await rm(partial, { force: true });
        throw Object.assign(new Error('bytes do not match the object name'), { fatal: attempt >= 1 });
      }
      const bad = c ? c.result() : null;
      if (bad) {
        if (partial) await rm(partial, { force: true });
        throw Object.assign(new Error(bad), { fatal: true });
      }
      if (dest) await rename(partial, dest);
      return { skipped: false, bytes: received };
    } catch (e) {
      await fh?.close().catch(() => {});
      if (e.fatal || attempt >= retries) throw e;
      await sleep(Math.min(8000, 250 * 2 ** attempt));
    }
  }
}

// verify (out omitted) or mirror (out given) a published game.
export async function verifyUrl({ manifestUrl, out = null, bootset = true, concurrency = 6, fetch: fetchImpl = globalThis.fetch, log = () => {} }) {
  const res = await fetchImpl(manifestUrl, { cache: 'no-store' });
  if (!res.ok) throw new Error('manifest: HTTP ' + res.status + ' for ' + manifestUrl);
  const text = await res.text();
  const files = new FileTable(JSON.parse(text), manifestUrl);
  const objects = files.objectList(), members = packMembers(files);
  const report = { objects: objects.length, bytes: 0, skipped: 0, missing: [], corrupt: [], files: files.count };
  log(`${files.name} version ${files.version}: ${files.count} files in ${objects.length} objects, ${mb(files.downloadBytes())}`);
  const tick = progress(log, objects.length, files.downloadBytes());
  await each(objects, concurrency, async (o) => {
    try {
      const r = await fetchObject({
        url: files.url(o.sid), size: o.size, hash: o.hash, fetchImpl,
        check: () => contentCheck(files, o, members.get(o.sid)),
        dest: out ? join(out, 'data', ...objectPath(o.hash).split('/')) : null,
      });
      report.bytes += r.bytes;
      if (r.skipped) report.skipped++;
    } catch (e) {
      (e.missing ? report.missing : report.corrupt).push(`${o.hash} (${files.path(o.sid)}): ${e.message}`);
    }
    tick(o.size);
  });
  report.ok = !report.missing.length && !report.corrupt.length;
  if (out && report.ok) {
    // The mirror serves its objects next to its manifest, whatever the original's dataPath was.
    const json = JSON.parse(text);
    json.dataPath = 'data/';
    if (bootset) {
      const b = await fetchImpl(new URL(typeof bootset === 'string' ? bootset : 'bootset.json', manifestUrl), { cache: 'no-store' }).catch(() => null);
      if (b?.ok && !/^text\/html\b/i.test(b.headers.get('content-type') || '')) {
        await writeFile(join(out, 'bootset.json'), await b.text());
        report.bootset = true;
      }
    }
    await writeFile(join(out, 'manifest.json'), JSON.stringify(json));
  }
  return report;
}
