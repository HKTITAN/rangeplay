// Format 3: objects stored as independently deflated blocks, inflated by the IO worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pack } from '../tools/pack.js';
import { verifyDir, verifyUrl } from '../tools/verify.js';
import { FileTable, objectPath } from '../src/shared/manifest.js';
import { inflateRaw } from '../src/io/core.js';
import { IoClient } from '../src/engine.js';
import { loadFiles, opfsStoreAt, readOnThreads, startCore, startServer } from './helpers.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
}

// Deterministic bytes: `text` compresses well (words from a small dictionary), `noise` does not shrink at all.
const WORDS = 'map texture sound model light brush entity origin angle target spawn trigger door plat'.split(' ');
function text(n, seed) {
  const rnd = lcg(seed), parts = [];
  let len = 0;
  while (len < n) {
    const w = WORDS[Math.floor(rnd() * WORDS.length)] + (rnd() < 0.1 ? '\n' : ' ');
    parts.push(w);
    len += w.length;
  }
  return Buffer.from(parts.join('')).subarray(0, n);
}
function noise(n, seed) {
  const rnd = lcg(seed), b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = Math.floor(rnd() * 256);
  return b;
}
// Compressible and incompressible stretches, in pieces of `piece` bytes, so some compressed blocks are stored raw.
function mixed(n, piece, seed) {
  const out = Buffer.alloc(n);
  for (let at = 0, i = 0; at < n; at += piece, i++) (i % 3 === 1 ? noise : text)(Math.min(piece, n - at), seed + i).copy(out, at);
  return out;
}

async function dataset(contents, options) {
  const dir = await mkdtemp(join(tmpdir(), 'rangeplay-z-'));
  const src = join(dir, 'src'), dist = join(dir, 'dist');
  for (const [name, bytes] of Object.entries(contents)) {
    const path = join(src, ...name.split('/'));
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, bytes);
  }
  const result = await pack({ src, out: dist, name: 'z', ...options });
  return { dir, src, dist, contents, result, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// 8 KB compressed blocks over 4 KB cache blocks: every compressed block is two cache blocks, so reads cross both kinds
// of edge often, and objects stay small.
const Z = { compress: true, compressBlock: 8192 };
const game = () => ({
  'maps/e1m1.bsp': mixed(300000 + 123, 8192, 1),   // raw blocks every third compressed block
  'progs.dat': text(70000, 2),
  'noise.bin': noise(20000, 3),                     // shrinks nowhere: stays a raw object
  'tiny.cfg': text(100, 4),                         // one partial block
  'empty.cfg': Buffer.alloc(0),
});

function check(results, reads, contents, files) {
  results.forEach((r, i) => {
    const [id, off, len] = reads[i];
    const data = contents[files.path(id)];
    const part = data.subarray(Math.min(off, data.length), Math.min(off + len, data.length));
    assert.equal(r.error, null, `read ${i} ${JSON.stringify(reads[i])}: ${r.error}`);
    assert.equal(r.n, part.length, `read ${i} length`);
    assert.equal(r.hash, sha(part), `read ${i} bytes`);
  });
}

// Reads that start and end on, just before and just after compressed-block and cache-block edges, plus random ones.
function edgeReads(files, contents) {
  const reads = [], rnd = lcg(7);
  for (const [name, data] of Object.entries(contents)) {
    const id = files.id(name), n = data.length;
    reads.push([id, 0, n]);
    for (const edge of [4096, 8192, 12288, 16384, 8192 * 7]) {
      if (edge > n) continue;
      for (const d of [-1, 0, 1]) {
        reads.push([id, Math.max(0, edge + d - 10), 20]);          // a few bytes across the edge
        reads.push([id, Math.max(0, edge + d), 8192 + 5]);          // more than a compressed block, from the edge
      }
    }
    for (let i = 0; i < 12; i++) reads.push([id, Math.floor(rnd() * Math.max(1, n)), 1 + Math.floor(rnd() * 30000)]);
    reads.push([id, Math.max(0, n - 7), 100]);                       // past the end
  }
  return reads;
}

test('pack --compress: format 3, a raw flag for blocks that do not shrink, raw objects for files that do not', async (t) => {
  const d = await dataset(game(), Z);
  t.after(d.cleanup);
  const m = d.result.manifest;
  assert.equal(m.format, 'rangeplay-manifest@3');
  assert.deepEqual(m.compression, { codec: 'deflate-raw', blockSize: 8192 });
  const files = new FileTable(m);
  const bsp = files.id('maps/e1m1.bsp'), noiseId = files.id('noise.bin'), empty = files.id('empty.cfg');
  const lengths = m.compressed[files.hash(bsp)][1];
  assert.equal(lengths.length, Math.ceil(files.size(bsp) / 8192));
  assert.ok(lengths.includes(0), 'a block of noise is stored raw');
  assert.ok(lengths.some((n) => n > 0), 'blocks of text are compressed');
  assert.ok(files.compressed(bsp) && files.compressed(files.id('progs.dat')) && files.compressed(files.id('tiny.cfg')));
  assert.ok(!files.compressed(noiseId) && !files.compressed(empty));
  // raw objects keep their content-hash names; compressed ones are named after their stored bytes
  assert.equal(files.url(noiseId), 'data/' + objectPath(files.hash(noiseId)));
  const stored = await readFile(join(d.dist, 'data', ...objectPath(m.compressed[files.hash(bsp)][0]).split('/')));
  assert.equal(stored.length, files.objectSize(bsp));
  assert.equal(sha(stored).slice(0, 32), m.compressed[files.hash(bsp)][0]);
  assert.ok(files.downloadBytes() < files.totalBytes() * 0.6, `${files.downloadBytes()} of ${files.totalBytes()} bytes on the wire`);
  assert.equal(d.result.servedBytes, files.downloadBytes());
  // the blocks inflate to the file, through the runtime's inflate
  const parts = [];
  for (let k = 0; k < lengths.length; k++) {
    const b = files.zBlock(bsp, k);
    parts.push(b.raw ? stored.subarray(b.start, b.end) : await inflateRaw(stored.subarray(b.start, b.end), b.size));
  }
  assert.ok(Buffer.concat(parts).equals(d.contents['maps/e1m1.bsp']));
});

test('compressed objects read correct bytes on engine threads, across block edges, and a second session reads from the cache', async (t) => {
  const d = await dataset(game(), Z);
  const srv = await startServer(d.dist);
  t.after(async () => { await srv.close(); await d.cleanup(); });
  const files = await loadFiles(srv.base);
  const reads = edgeReads(files, d.contents);
  const cacheDir = join(d.dir, 'cache');
  await mkdir(cacheDir);

  const first = startCore(files, { store: opfsStoreAt(cacheDir, files) });
  check(await readOnThreads(first, reads), reads, d.contents, files);
  const s = first.core.snapshot();
  assert.ok(s.blocksInflated > 0, 'blocks were inflated');
  assert.ok(s.bytesFetched < files.totalBytes() * 0.6, `${s.bytesFetched} bytes fetched for ${files.totalBytes()} of content`);
  assert.equal(s.readErrors, 0);
  first.core.close();

  // The store keeps inflated blocks, keyed by content: the second session needs no network and no inflate.
  const second = startCore(files, { store: opfsStoreAt(cacheDir, files) });
  check(await readOnThreads(second, reads), reads, d.contents, files);
  assert.equal(second.core.snapshot().bytesFetched, 0);
  assert.equal(second.core.snapshot().blocksInflated, 0);
  second.core.close();
});

test('a small read fetches only the compressed blocks it covers', async (t) => {
  const contents = { 'big.pak': text(2 * 1048576, 11) };
  const d = await dataset(contents, { compress: true });   // default: 64 KB compressed blocks
  const srv = await startServer(d.dist);
  t.after(async () => { await srv.close(); await d.cleanup(); });
  const files = await loadFiles(srv.base);
  const id = files.id('big.pak');
  const c = startCore(files);
  // 100 bytes across the edge of compressed blocks 5 and 6: exactly those two are fetched
  const reads = [[id, 6 * 65536 - 50, 100]];
  check(await readOnThreads(c, reads, 1), reads, contents, files);
  const want = files.zBlock(id, 6).end - files.zBlock(id, 5).start;
  assert.equal(c.core.snapshot().bytesFetched, want);
  assert.equal(c.core.snapshot().blocksInflated, 2);
  c.core.close();
});

test('packs are compressed too; a hint, the boot set and fill work on compressed objects', async (t) => {
  const contents = { 'big.pak': mixed(400000, 8192, 20) };
  for (let i = 0; i < 60; i++) contents[`scripts/s${i}.qc`] = text(500 + i * 97, 100 + i);
  const d = await dataset(contents, { ...Z, packSmall: 16384, packMax: 65536 });
  const srv = await startServer(d.dist);
  t.after(async () => { await srv.close(); await d.cleanup(); });
  const files = await loadFiles(srv.base);
  assert.ok(files.packCount > 0);
  for (let p = 0; p < files.packCount; p++) assert.ok(files.compressed(files.count + p), 'pack ' + p + ' is compressed');

  const c = startCore(files);
  // a hint fetches the compressed blocks ahead of the read, which then does not wait
  const hintedId = files.id('big.pak');
  new IoClient(c.buffer, 0).hint(hintedId, 300000, 20000);
  for (let i = 0; i < 200 && c.core.snapshot().hintsFetched < 1; i++) await new Promise((r) => setTimeout(r, 5));
  await Promise.all([...c.core.inflight.values()].map((e) => e.promise.catch(() => {})));
  const hinted = [[hintedId, 300000, 20000]];
  check(await readOnThreads(c, hinted, 1), hinted, contents, files);
  assert.equal(c.core.snapshot().hintsFetched, 1);
  assert.equal(c.core.snapshot().readsWaited, 0, 'the hinted read did not wait');
  await c.core.prefetchBootset({
    format: 'rangeplay-bootset@1',
    files: [['scripts/s3.qc', [[0, 99]]], ['big.pak', [[100000, 150000]]]],
  });
  const before = c.core.snapshot().requests;
  const warm = [[files.id('scripts/s3.qc'), 0, 100], [files.id('big.pak'), 100000, 50001]];
  check(await readOnThreads(c, warm, 1), warm, contents, files);
  assert.equal(c.core.snapshot().requests, before, 'the boot set brought every byte of these reads');
  await c.core.fill(true);
  const after = c.core.snapshot().requests;
  const all = Object.keys(contents).map((n) => [files.id(n), 0, contents[n].length]);
  check(await readOnThreads(c, all), all, contents, files);
  assert.equal(c.core.snapshot().requests, after, 'fill brought everything');
  c.core.close();
});

test('verify: a corrupt compressed block is reported, by its name and by the block that will not inflate', async (t) => {
  const d = await dataset(game(), Z);
  t.after(d.cleanup);
  assert.equal((await verifyDir({ dist: d.dist })).ok, true);
  const m = JSON.parse(await readFile(join(d.dist, 'manifest.json'), 'utf8'));
  const files = new FileTable(m), bsp = files.id('maps/e1m1.bsp');
  const [zhash, lengths] = m.compressed[files.hash(bsp)];
  const path = join(d.dist, 'data', ...objectPath(zhash).split('/'));
  const good = await readFile(path);
  const k = lengths.findIndex((n) => n > 0 && n > 20);
  const bad = Buffer.from(good);
  const { start, end } = files.zBlock(bsp, k);
  for (let i = start; i < end; i++) bad[i] ^= 0x5a;   // the block is garbage now
  await writeFile(path, bad);

  // its bytes no longer match its name
  let r = await verifyDir({ dist: d.dist });
  assert.equal(r.ok, false);
  assert.match(r.corrupt.join('\n'), /maps\/e1m1\.bsp, compressed\): its bytes do not match its name/);

  // a manifest that names the damaged bytes (a broken packer, say): the block itself is reported
  const rehash = sha(bad).slice(0, 32);
  m.compressed[files.hash(bsp)][0] = rehash;
  await mkdir(join(d.dist, 'data', rehash.slice(0, 2)), { recursive: true });
  await writeFile(join(d.dist, 'data', ...objectPath(rehash).split('/')), bad);
  await writeFile(join(d.dist, 'manifest.json'), JSON.stringify(m));
  r = await verifyDir({ dist: d.dist });
  assert.equal(r.ok, false);
  assert.match(r.corrupt.join('\n'), new RegExp(`compressed block ${k} (does not inflate|inflates to)`));

  // the runtime refuses it too: the read fails instead of handing the engine garbage
  const srv = await startServer(d.dist);
  t.after(() => srv.close());
  const served = await loadFiles(srv.base);
  const c = startCore(served);
  const reads = [[bsp, k * 8192, 10]];
  const [res] = await readOnThreads(c, reads, 1);
  assert.equal(res.n, -1, 'the read failed');
  assert.ok(res.error);
  assert.equal(c.core.snapshot().readErrors, 1);
  assert.match(c.log.join('\n'), new RegExp(`compressed block ${k} is corrupt`));
  c.core.close();
});

test('verify and mirror over HTTP understand format 3', async (t) => {
  const d = await dataset(game(), { ...Z, packSmall: 4096 });
  const srv = await startServer(d.dist);
  const out = join(d.dir, 'mirror');
  t.after(async () => { await srv.close(); await d.cleanup(); });
  const files = await loadFiles(srv.base);
  assert.equal(files.json.format, 'rangeplay-manifest@3');
  assert.ok(files.downloadBytes() < files.totalBytes());
  const r = await verifyUrl({ manifestUrl: srv.base + 'manifest.json', out });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.bytes, files.downloadBytes(), 'downloads the compressed bytes');
  assert.equal((await verifyDir({ dist: out })).ok, true);
  const copy = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8'));
  assert.deepEqual(copy.compressed, JSON.parse(await readFile(join(d.dist, 'manifest.json'), 'utf8')).compressed);
});

// Packed with compression off, by the code of 0.2.0 (main at 52c9113): the same inputs must give the same bytes.
const BYTE_IDENTICAL = {
  format1: 'eafc9307bcbc469fadba68a13b2a57a98bc10b15c768402eb4b51f55c5ec4f5d',
  format2: '39368e6cfb06f88d1a090be54c3e7bd07ffbb031aedb656e7ed7f8e7c2e673b2',
};
const fixed = () => ({
  'maps/e1m1.bsp': mixed(300000 + 123, 8192, 1),
  'progs.dat': text(70000, 2),
  'noise.bin': noise(20000, 3),
  'cfg/a.cfg': text(1000, 5),
  'cfg/b.cfg': text(2000, 6),
  'cfg/c.cfg': text(3000, 7),
  'empty.cfg': Buffer.alloc(0),
});

test('compression off: formats 1 and 2 stay byte-identical, and --compress that shrinks nothing writes them too', async (t) => {
  const one = await dataset(fixed(), {});
  const two = await dataset(fixed(), { packSmall: 4096 });
  const none = await dataset({ 'a.bin': noise(50000, 8), 'b.bin': noise(3000, 9) }, { compress: true });
  t.after(async () => { await one.cleanup(); await two.cleanup(); await none.cleanup(); });
  assert.equal(sha(await readFile(join(one.dist, 'manifest.json'))), BYTE_IDENTICAL.format1);
  assert.equal(sha(await readFile(join(two.dist, 'manifest.json'))), BYTE_IDENTICAL.format2);
  assert.equal(none.result.manifest.format, 'rangeplay-manifest@1');
  assert.equal(none.result.manifest.compressed, undefined);
});

test('manifests of formats 1 and 2 still load, with every object raw', () => {
  const h = (c) => c.repeat(32);
  const v1 = new FileTable({ format: 'rangeplay-manifest@1', name: 'old', version: 'x', blockSize: 4096, files: [['a', 10, h('a')], ['b', 0, h('b')]] }, 'https://cdn.example/g/manifest.json');
  assert.equal(v1.url(0), 'https://cdn.example/g/data/aa/' + h('a'));
  assert.equal(v1.compressed(0), false);
  assert.equal(v1.zUnit(0), 1);
  assert.equal(v1.objectSize(0), 10);
  assert.deepEqual(v1.objectList().map((o) => [o.hash, o.size, o.content]), [[h('a'), 10, undefined], [h('b'), 0, undefined]]);
  const v2 = new FileTable({ format: 'rangeplay-manifest@2', packs: [[h('c'), 30]], files: [['a', 10, h('a'), 0, 0], ['b', 20, h('b'), 0, 10], ['d', 5, h('d')]] });
  assert.equal(v2.url(v2.sid(0)), 'data/cc/' + h('c'));
  assert.equal(v2.compressed(v2.sid(0)), false);
  assert.equal(v2.downloadBytes(), 35);
});

test('manifest: format 3 entries are validated', () => {
  const h = (c) => c.repeat(32);
  const base = { format: 'rangeplay-manifest@3', blockSize: 4096, compression: { codec: 'deflate-raw', blockSize: 8192 }, packs: [], files: [['a', 10000, h('a')]] };
  const ok = new FileTable({ ...base, compressed: { [h('a')]: [h('e'), [100, 0]] } });
  assert.equal(ok.objectSize(0), 100 + (10000 - 8192));
  assert.equal(ok.url(0), 'data/ee/' + h('e'));
  assert.deepEqual(ok.zBlock(0, 1), { start: 100, end: 100 + 1808, size: 1808, raw: true });
  assert.throws(() => new FileTable({ ...base, compressed: { [h('a')]: [h('e'), [100]] } }), /bad compressed entry/);
  assert.throws(() => new FileTable({ ...base, compressed: { [h('a')]: [h('e'), [8192, 0]] } }), /bad block length/);
  assert.throws(() => new FileTable({ ...base, compressed: { [h('a')]: ['nothex', [100, 0]] } }), /bad compressed entry/);
  assert.throws(() => new FileTable({ ...base, compression: { codec: 'zstd', blockSize: 8192 }, compressed: {} }), /unknown compression codec/);
  assert.throws(() => new FileTable({ ...base, compression: { codec: 'deflate-raw', blockSize: 2048 }, compressed: {} }), /compression blockSize/);
  assert.throws(() => new FileTable({ ...base, compression: { codec: 'deflate-raw', blockSize: 3 * 2 ** 31 }, compressed: {} }), /compression blockSize/);
  assert.throws(() => new FileTable({ ...base, compression: { codec: 'deflate-raw', blockSize: 2 ** 25 }, compressed: {} }), /compression blockSize/);
  assert.throws(() => new FileTable({ ...base }), /compressed must be an object/);
});

test('pack --compress: two packs into one folder at once both write objects that match their names', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rangeplay-z-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'dist');
  for (const [name, seed] of [['a', 30], ['b', 40]]) {
    for (let i = 0; i < 4; i++) {
      await mkdir(join(dir, name), { recursive: true });
      await writeFile(join(dir, name, `f${i}.dat`), mixed(50000 + i * 977, 8192, seed + i));
    }
  }
  const [a, b] = await Promise.all(['a', 'b'].map((n) => pack({ src: join(dir, n), out, name: n, ...Z })));
  for (const r of [a, b]) {
    await writeFile(join(out, 'manifest.json'), JSON.stringify(r.manifest));
    const v = await verifyDir({ dist: out });
    assert.equal(v.ok, true, JSON.stringify(v.corrupt));
  }
});

test('verify refuses a compressed block with bytes after the end of its stream, as players\' browsers do', async (t) => {
  const d = await dataset({ 'progs.dat': text(30000, 50) }, Z);
  t.after(d.cleanup);
  const m = JSON.parse(await readFile(join(d.dist, 'manifest.json'), 'utf8'));
  const files = new FileTable(m), id = files.id('progs.dat'), [zhash, lengths] = m.compressed[files.hash(id)];
  const body = await readFile(join(d.dist, 'data', ...objectPath(zhash).split('/')));
  // block 1 gets 3 junk bytes: zlib still inflates it; the Compression Streams spec refuses it (so does Node 26),
  // Node 22's DecompressionStream does not, so verify takes the strict side
  const b1 = files.zBlock(id, 1);
  const junk = Buffer.concat([body.subarray(0, b1.end), Buffer.from([1, 2, 3]), body.subarray(b1.end)]);
  const rehash = sha(junk).slice(0, 32);
  m.compressed[files.hash(id)] = [rehash, lengths.map((n, k) => (k === 1 ? n + 3 : n))];
  await mkdir(join(d.dist, 'data', rehash.slice(0, 2)), { recursive: true });
  await writeFile(join(d.dist, 'data', ...objectPath(rehash).split('/')), junk);
  await writeFile(join(d.dist, 'manifest.json'), JSON.stringify(m));
  const r = await verifyDir({ dist: d.dist });
  assert.equal(r.ok, false);
  assert.match(r.corrupt.join('\n'), /compressed block 1 has 3 bytes after the end of its stream/);
});

// Version 1 read whole into a persistent store, then version 2 changes the two biggest files: their old inflated
// blocks are dead space in the store. Returns version 2 with a store opened on it and an IoCore serving it.
async function updatedStore(t) {
  const d = await dataset(game(), Z);
  const srv = await startServer(d.dist);
  t.after(async () => { await srv.close(); await d.cleanup(); });
  const cacheDir = join(d.dir, 'cache');
  await mkdir(cacheDir);
  const v1 = await loadFiles(srv.base);
  const one = startCore(v1, { store: opfsStoreAt(cacheDir, v1) });
  check(await readOnThreads(one, whole(v1, d.contents)), whole(v1, d.contents), d.contents, v1);
  one.core.close();
  const changed = ['maps/e1m1.bsp', 'progs.dat'];
  const contents = { ...d.contents, 'maps/e1m1.bsp': mixed(320000, 8192, 90), 'progs.dat': text(90000, 91) };
  for (const name of changed) await writeFile(join(d.src, ...name.split('/')), contents[name]);
  await pack({ src: d.src, out: d.dist, name: 'z', ...Z });
  const v2 = await loadFiles(srv.base);
  assert.notEqual(v2.version, v1.version);
  const store = opfsStoreAt(cacheDir, v2, { autoCompact: false, compactStepBytes: 8192 });
  const oldBytes = changed.reduce((n, p) => n + d.contents[p].length, 0);
  assert.ok(store.stats().deadBytes >= oldBytes, 'version 1 of the changed files is dead space: ' + store.stats().deadBytes);
  return { cacheDir, v2, contents, changed, store, core: startCore(v2, { store }) };
}
const whole = (files, contents) => Object.keys(contents).map((n) => [files.id(n), 0, contents[n].length]);

// What a compaction controls: no dead space is left, beyond the few blocks of slack store.test.js allows too, and
// data.bin is no bigger than the live blocks plus that slack. How data.bin's size compares with its size before the
// compaction depends on how many of version 2's fetches landed while it ran, so that is not asserted.
function assertCompact(store, bs) {
  const s = store.stats();
  assert.ok(s.deadBytes < 4 * bs, 'dead after: ' + JSON.stringify(s));
  assert.ok(store.data.getSize() <= s.bytes + 4 * bs, `data.bin ${store.data.getSize()} for ${s.bytes} live bytes`);
}

test('compaction moves inflated blocks of compressed objects, and reads stay correct while it runs', async (t) => {
  const { cacheDir, v2, contents, changed, store, core: two } = await updatedStore(t);
  const reads = edgeReads(v2, contents);
  const [r, results] = await Promise.all([store.compact(), readOnThreads(two, reads, 4)]);
  check(results, reads, contents, v2);
  assert.ok(r.steps > 1, JSON.stringify(r));
  assertCompact(store, v2.blockSize);
  const changedBytes = changed.reduce((n, p) => n + v2.objectSize(v2.id(p)), 0);
  const fetched = two.core.snapshot().bytesFetched;
  assert.ok(fetched > 0 && fetched <= changedBytes, `fetched ${fetched} bytes; only the changed files' ${changedBytes} were new`);
  two.core.close();

  // reopened after the compaction: every block of version 2 is there, inflated, and nothing is fetched or inflated
  const three = startCore(v2, { store: opfsStoreAt(cacheDir, v2, { autoCompact: false }) });
  check(await readOnThreads(three, whole(v2, contents)), whole(v2, contents), contents, v2);
  assert.equal(three.core.snapshot().bytesFetched, 0);
  assert.equal(three.core.snapshot().blocksInflated, 0);
  three.core.close();
});

test('compaction with every fetch landing in the middle of it: data.bin grows, and is still compact', async (t) => {
  const { v2, contents, store, core } = await updatedStore(t);
  const before = store.data.getSize();
  assert.equal(store.compactStep(), true);   // the first step only drops dead entries
  check(await readOnThreads(core, whole(v2, contents)), whole(v2, contents), contents, v2);
  while (store.compactStep());
  // version 2's new blocks (more than version 1's dead ones) were appended while the compaction ran
  assert.ok(store.data.getSize() > before, `${store.data.getSize()} after, ${before} before`);
  assertCompact(store, v2.blockSize);
  core.core.close();
});
