// The persistent store's compaction: dead versions reclaimed in place, crash safety at every disk operation, reads and
// fetches while it runs, quota errors, and big stores that used to be thrown away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pack } from '../tools/pack.js';
import { FileTable } from '../src/shared/manifest.js';
import { OpfsStore } from '../src/io/store-opfs.js';
import { loadFiles, makeDataset, opfsStoreAt, readOnThreads, startCore, startServer } from './helpers.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

// ---- a version of a game: its file table and the bytes of every store id --------------------------------------------

async function tableAt(dist) {
  return new FileTable(JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8')), 'http://127.0.0.1/manifest.json');
}

function version(files, contents) {
  return { files, bytes: (sid) => contents[files.path(sid)] };
}

// v1 from `sizes`; v2 with the files in `changed` replaced by new random bytes of that size (the rest identical).
async function twoVersions(sizes, changed) {
  const ds = await makeDataset(sizes);
  const v1 = version(await tableAt(ds.dist), { ...ds.contents });
  const c2 = { ...ds.contents };
  for (const [name, size] of Object.entries(changed)) {
    c2[name] = randomBytes(size);
    await writeFile(join(ds.src, ...name.split('/')), c2[name]);
  }
  const dist2 = join(ds.dir, 'dist2');
  await pack({ src: ds.src, out: dist2, name: 'test' });
  return { ds, dist2, v1, v2: version(await tableAt(dist2), c2) };
}

const sids = (files) => Array.from({ length: files.objects }, (_, i) => i).filter((i) => !files.packed(i) && files.size(i) > 0);

// Stores every block of v (except those `skip` says to leave out) in runs of up to `runBlocks` blocks, the files
// interleaved, so that a file that dies leaves holes all over data.bin.
function fill(store, v, { runBlocks = 6, skip = () => false } = {}) {
  const { files } = v, bs = files.blockSize;
  const queues = sids(files).map((id) => ({ id, next: 0 }));
  for (let busy = true; busy;) {
    busy = false;
    for (const q of queues) {
      const n = files.blocks(q.id);
      while (q.next < n && (skip(q.id, q.next) || store.has(q.id, q.next))) q.next++;
      if (q.next >= n) continue;
      busy = true;
      let last = q.next;
      while (last + 1 < n && last + 1 - q.next < runBlocks && !skip(q.id, last + 1) && !store.has(q.id, last + 1)) last++;
      const start = q.next * bs, bytes = Math.min(files.size(q.id), (last + 1) * bs) - start;
      const run = store.beginRun(q.id, q.next, bytes);
      const src = v.bytes(q.id).subarray(start, start + bytes);
      for (let p = 0; p < bytes; p += 5000) run.write(src.subarray(p, p + 5000), p);
      store.endRun(run);
      q.next = last + 1;
    }
  }
  store.flush();
}

// Checks every block the store has against v. `all`: every block of v must be there. Returns the blocks present.
function checkBlocks(store, v, { all = false, label = '' } = {}) {
  const { files } = v, bs = files.blockSize, dst = new Uint8Array(bs);
  let present = 0;
  for (const id of sids(files)) {
    for (let b = 0; b < files.blocks(id); b++) {
      if (!store.has(id, b)) {
        if (all) assert.fail(`${label}: block ${b} of ${files.path(id)} is missing`);
        continue;
      }
      const len = files.blockLen(id, b);
      assert.equal(store.read(id, b * bs, len, dst, 0), len, `${label}: read of block ${b} of ${files.path(id)}`);
      const want = v.bytes(id).subarray(b * bs, b * bs + len);
      if (Buffer.compare(Buffer.from(dst.buffer, 0, len), want) !== 0) assert.fail(`${label}: block ${b} of ${files.path(id)} has wrong bytes`);
      present++;
    }
  }
  return present;
}

function blocksOf(v, names) {
  let n = 0;
  for (const name of names) n += v.files.blocks(v.files.id(name));
  return n;
}

// ---- in-memory sync access handles that model what a crash keeps -------------------------------------------------------

// Like FileSystemSyncAccessHandle. Every write, truncate and flush goes to `rec` (if any) in global order. A write
// past `limit` writes what fits below it and throws a quota error; `refuse(at, length, size)` returning true makes a
// write throw one without writing anything.
// `written` counts the bytes written.
const quotaError = () => Object.assign(new Error('the quota is exceeded'), { name: 'QuotaExceededError' });

class MemHandle {
  constructor(bytes = new Uint8Array(0), { rec = null, name = '', limit = Infinity, refuse = null } = {}) {
    this.buf = new Uint8Array(Math.max(4096, bytes.length));
    this.buf.set(bytes);
    this.size = bytes.length;
    this.rec = rec;
    this.name = name;
    this.limit = limit;
    this.refuse = refuse;
    this.written = 0;
  }
  #room(n) {
    if (n <= this.buf.length) return;
    const b = new Uint8Array(Math.max(n, this.buf.length * 2));
    b.set(this.buf.subarray(0, this.size));
    this.buf = b;
  }
  read(view, { at }) {
    const n = Math.max(0, Math.min(view.byteLength, this.size - at));
    new Uint8Array(view.buffer, view.byteOffset, n).set(this.buf.subarray(at, at + n));
    return n;
  }
  write(view, { at }) {
    const src = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    if (this.refuse?.(at, src.length, this.size)) throw quotaError();
    if (at + src.length > this.limit) {
      if (at < this.limit) this.write(src.subarray(0, this.limit - at), { at });
      throw quotaError();
    }
    this.written += src.length;
    this.#room(at + src.length);
    this.buf.set(src, at);
    if (at + src.length > this.size) this.size = at + src.length;
    this.rec?.push({ h: this.name, op: 'write', at, data: src.slice() });
    return src.length;
  }
  truncate(n) {
    this.#room(n);
    if (n < this.size) this.buf.fill(0, n, this.size);
    this.size = n;
    this.rec?.push({ h: this.name, op: 'truncate', n });
  }
  getSize() { return this.size; }
  flush() { this.rec?.push({ h: this.name, op: 'flush' }); }
  close() {}
  bytes() { return this.buf.slice(0, this.size); }
}

function memStore(files, img, opts = {}, handleOpts = {}) {
  const data = new MemHandle(img.data, { name: 'data', ...handleOpts.data });
  const journal = new MemHandle(img.journal, { name: 'journal', ...handleOpts.journal });
  return new OpfsStore({ files, data, journal, autoCompact: false, ...opts });
}

const imageOf = (store) => ({ data: store.data.bytes(), journal: store.journal.bytes() });

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 >>> 0) / 4294967296);
}

// Replays recorded operations. Per handle: `durable` is what a flush made permanent, `pending` the operations since.
class CrashModel {
  constructor(start) {
    this.durable = { data: new MemHandle(start.data), journal: new MemHandle(start.journal) };
    this.pending = { data: [], journal: [] };
  }
  static apply(h, o, rnd = null) {
    if (o.op === 'truncate') return h.truncate(o.n);
    if (!rnd) return h.write(o.data, { at: o.at });
    // a torn write: only some of its 512-byte sectors reach the disk
    for (let s = Math.floor(o.at / 512) * 512; s < o.at + o.data.length; s += 512) {
      const a = Math.max(s, o.at), b = Math.min(s + 512, o.at + o.data.length);
      if (rnd() < 0.5) h.write(o.data.subarray(a - o.at, b - o.at), { at: a });
    }
  }
  step(o) {
    if (o.op === 'flush') {
      for (const p of this.pending[o.h]) CrashModel.apply(this.durable[o.h], p);
      this.pending[o.h] = [];
    } else {
      this.pending[o.h].push(o);
    }
  }
  // mode: 'none' (only what was flushed), 'all' (everything written), or a seed for a random, possibly torn, subset
  image(mode) {
    const rnd = typeof mode === 'number' ? rng(mode) : null;
    const out = {};
    for (const h of ['data', 'journal']) {
      const img = new MemHandle(this.durable[h].bytes());
      for (const o of this.pending[h]) {
        if (mode === 'none') break;
        if (mode === 'all') CrashModel.apply(img, o);
        else if (rnd() < 0.6) CrashModel.apply(img, o, o.op === 'write' && rnd() < 0.4 ? rnd : null);
      }
      out[h] = img.bytes();
    }
    return out;
  }
}

// ---- tests ------------------------------------------------------------------------------------------------------------

const SIZES = { 'a.bin': 300000, 'b.bin': 200000, 'c.bin': 150000, 'd.txt': 3000, 'sub/e.bin': 4096 * 5 + 7 };
const CHANGED = { 'b.bin': 220000, 'c.bin': 120000 };

test('compaction reclaims the space of old versions, keeps every live block, and a rollback reads no garbage', async (t) => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  const dir = join(ds.dir, 'store');
  await mkdir(dir);
  try {
    const one = opfsStoreAt(dir, v1.files);
    fill(one, v1);
    one.close();

    const two = opfsStoreAt(dir, v2.files, { autoCompact: false, compactStepBytes: 32768 });
    fill(two, v2);   // the changed files land behind the old versions
    const s = two.stats();
    assert.ok(s.deadBytes > 0, 'dead bytes: ' + s.deadBytes);
    assert.equal(s.compacting, false);
    const r = await two.compact();
    t.diagnostic(`data.bin ${r.before} -> ${r.after} bytes in ${r.steps} steps (dead before: ${s.deadBytes})`);
    assert.equal(r.before, s.bytes + s.deadBytes);
    assert.ok(r.after < r.before, 'data.bin shrank');
    assert.equal(r.after, (await stat(join(dir, 'data.bin'))).size);
    assert.ok(two.stats().deadBytes < 4 * v2.files.blockSize, 'dead after: ' + two.stats().deadBytes);
    checkBlocks(two, v2, { all: true, label: 'after compaction' });
    two.close();

    const three = opfsStoreAt(dir, v2.files, { autoCompact: false });
    checkBlocks(three, v2, { all: true, label: 'reopened' });
    three.close();

    // rolling back to v1: its unchanged files are there, the old b and c are gone, nothing reads wrong bytes
    const back = opfsStoreAt(dir, v1.files, { autoCompact: false });
    const present = checkBlocks(back, v1, { label: 'rollback' });
    assert.equal(present, blocksOf(v1, ['a.bin', 'd.txt', 'sub/e.bin']));
    back.close();
  } finally {
    await ds.cleanup();
  }
});

test('a crash at any disk operation of a compaction loses nothing and reads no garbage', async (t) => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const bs = v2.files.blockSize, late = v2.files.id('b.bin');
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const before = imageOf(one);
    // v2: everything but the second half of b.bin, which a fetch running during the compaction brings
    const lateFirst = Math.floor(v2.files.blocks(late) / 2);
    const two = memStore(v2.files, before);
    fill(two, v2, { skip: (id, b) => id === late && b >= lateFirst });
    const start = imageOf(two);
    const flushed = checkBlocks(two, v2, { label: 'before' });

    const rec = [];
    const store = memStore(v2.files, start, { compactStepBytes: 24576 }, { data: { rec }, journal: { rec } });
    const lateBytes = v2.files.size(late) - lateFirst * bs;
    let run = null, steps = 0;
    while (store.compactStep()) {
      steps++;
      if (steps === 2) {
        run = store.beginRun(late, lateFirst, lateBytes);
        run.write(v2.bytes(late).subarray(lateFirst * bs, lateFirst * bs + 9000), 0);
      }
      if (steps === 3) run.write(v2.bytes(late).subarray(lateFirst * bs + 9000), 9000);
      if (steps === 4) store.endRun(run);
    }
    assert.ok(steps >= 6, 'steps: ' + steps);
    store.flush();
    checkBlocks(store, v2, { all: true, label: 'live store' });
    t.diagnostic(`${rec.length} disk operations in ${steps} steps`);

    const model = new CrashModel(start);
    let images = 0;
    for (let k = 0; k <= rec.length; k++) {
      if (k) model.step(rec[k - 1]);
      for (const mode of ['none', 'all', k * 3 + 1, k * 3 + 2, k * 3 + 3]) {
        const img = model.image(mode), label = `crash after op ${k} (${mode})`;
        images++;
        const back = memStore(v1.files, img);
        checkBlocks(back, v1, { label: label + ', v1' });
        const again = memStore(v2.files, img, { compactStepBytes: 24576 });
        const present = checkBlocks(again, v2, { label });
        assert.ok(present >= flushed, `${label}: ${present} blocks, ${flushed} were stored before`);
        if (typeof mode !== 'number' || mode % 3 === 1) {
          while (again.compactStep());
          assert.ok(again.stats().deadBytes < 4 * bs, `${label}: dead after: ${again.stats().deadBytes}`);
          assert.equal(again.data.getSize(), again.stats().bytes + again.stats().deadBytes);
          checkBlocks(again, v2, { label: label + ', compacted again' });
          const reload = memStore(v2.files, imageOf(again));
          assert.equal(checkBlocks(reload, v2, { label: label + ', compacted again, reloaded' }), present);
        }
      }
    }
    t.diagnostic(`${images} crash images checked`);
  } finally {
    await ds.cleanup();
  }
});

test('reads and fetches carry on between compaction steps', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const bs = v2.files.blockSize, late = v2.files.id('c.bin');
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const two = memStore(v2.files, imageOf(one), { compactStepBytes: 16384 });
    fill(two, v2, { skip: (id) => id === late });
    const run = two.beginRun(late, 0, v2.files.size(late));   // begun before the compaction
    const src = v2.bytes(late);
    let steps = 0, pos = 0;
    while (two.compactStep()) {
      steps++;
      checkBlocks(two, v2, { label: 'between steps' });
      if (pos < src.length) {
        const n = Math.min(20000, src.length - pos);
        run.write(src.subarray(pos, pos + n), pos);
        pos += n;
        if (pos === src.length) two.endRun(run);
      }
    }
    assert.equal(pos, src.length, 'the fetch finished during the compaction (' + steps + ' steps)');
    checkBlocks(two, v2, { all: true, label: 'after' });
    two.flush();
    checkBlocks(memStore(v2.files, imageOf(two)), v2, { all: true, label: 'reopened' });
  } finally {
    await ds.cleanup();
  }
});

test('engine threads read correct bytes while compact() runs under an IoCore', async (t) => {
  const { ds, dist2, v1, v2: local } = await twoVersions(SIZES, CHANGED);
  const dir = join(ds.dir, 'store');
  await mkdir(dir);
  const srv = await startServer(dist2);
  try {
    const v2 = { files: await loadFiles(srv.base), bytes: local.bytes };   // the same manifest, with the server's URLs
    const one = opfsStoreAt(dir, v1.files);
    fill(one, v1);
    one.close();
    const store = opfsStoreAt(dir, v2.files, { autoCompact: false, compactStepBytes: 8192 });
    const rt = startCore(v2.files, { store });
    const names = Object.keys(SIZES);
    const reads = [];
    for (const name of names) for (let off = 0; off < v2.bytes(v2.files.id(name)).length; off += 7000) reads.push([v2.files.id(name), off, 9000]);
    const [r, results] = await Promise.all([store.compact(), readOnThreads(rt, reads, 4)]);
    results.forEach((res, i) => {
      const [id, off, len] = reads[i], whole = v2.bytes(id), part = whole.subarray(off, Math.min(off + len, whole.length));
      assert.equal(res.error, null);
      assert.equal(res.hash, sha(part), `read ${i} of ${v2.files.path(id)}`);
    });
    // the changed files were fetched while it ran: data.bin ends up holding every live block and (almost) nothing else
    const s = store.stats();
    t.diagnostic(`data.bin ${r.before} -> ${r.after} bytes in ${r.steps} steps while fetching ${s.bytes - (r.before - 350000)} bytes`);
    assert.ok(r.steps > 3, JSON.stringify(r));
    assert.ok(s.deadBytes < 4 * v2.files.blockSize, JSON.stringify(s));
    assert.equal(s.bytes, 663487);
    rt.core.close();
    const again = opfsStoreAt(dir, v2.files, { autoCompact: false });
    checkBlocks(again, v2, { all: true, label: 'reopened' });
    again.close();
  } finally {
    await srv.close();
    await ds.cleanup();
  }
});

test('when no journal write fits, compaction is abandoned and later entries leave no gap behind', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const logs = [];
    const two = memStore(v2.files, imageOf(one), { log: (l) => logs.push(l) });
    fill(two, v2, { skip: (id) => id === v2.files.id('b.bin') });
    const before = two.data.getSize();
    const stored = checkBlocks(two, v2, { label: 'before' });
    two.journal.refuse = (at, len) => len > 2048;   // small appends fit, a copy of the journal does not
    const r = await two.compact();
    assert.equal(r.after, before);
    assert.ok(logs.some((l) => /compaction abandoned/.test(l)), logs.join(String.fromCharCode(10)));
    assert.equal(two.stats().compacting, false);
    assert.equal(checkBlocks(two, v2, { label: 'after the quota error' }), stored, 'nothing lost');
    fill(two, v2);   // b.bin now: its entries are appended to the journal
    const reloadLogs = [];
    const back = memStore(v2.files, imageOf(two), { log: (l) => reloadLogs.push(l) });
    assert.ok(!reloadLogs.some((l) => /damaged/.test(l)), reloadLogs.join(String.fromCharCode(10)));
    checkBlocks(back, v2, { all: true, label: 'reloaded' });
    checkBlocks(memStore(v1.files, imageOf(two)), v1, { label: 'reloaded, v1' });
  } finally {
    await ds.cleanup();
  }
});

test('when the journal header cannot be written, the store stops writing the journal but keeps reading', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const logs = [];
    const two = memStore(v2.files, imageOf(one), { log: (l) => logs.push(l) });
    const bid = v2.files.id('b.bin');
    fill(two, v2, { skip: (id) => id === bid });
    two.journal.refuse = (at) => at === 0;   // the commit itself fails: did it reach the disk or not?
    const r = await two.compact();
    assert.ok(logs.some((l) => /compaction abandoned/.test(l)), logs.join(String.fromCharCode(10)));
    assert.equal(r.after, r.before);
    assert.equal(two.stats().full, true);
    const size = two.journal.getSize();
    const run = two.beginRun(bid, 0, v2.files.blockLen(bid, 0));
    assert.equal(run.overflow, true, 'new data is cached in memory');
    run.write(v2.bytes(bid).subarray(0, run.bytes), 0);
    two.endRun(run);
    two.flush();
    assert.equal(two.journal.getSize(), size, 'nothing appended to the journal');
    checkBlocks(two, v2, { label: 'in session' });
    const unchanged = blocksOf(v2, ['a.bin', 'd.txt', 'sub/e.bin', 'c.bin']);
    assert.equal(checkBlocks(memStore(v2.files, imageOf(two)), v2, { label: 'reloaded' }), unchanged);
    checkBlocks(memStore(v1.files, imageOf(two)), v1, { label: 'reloaded, v1' });
  } finally {
    await ds.cleanup();
  }
});

test('a torn journal on a disk with no quota left keeps its live blocks, and is cleaned up once there is room', async () => {
  const { ds, v1 } = await twoVersions(SIZES, {});
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const img = imageOf(one);
    const torn = img.journal.slice();
    torn[32 + 32 * 3 + 16] ^= 0xff;   // one entry's offset: its checksum no longer matches
    const all = checkBlocks(one, v1, { all: true, label: 'before' });

    // no room for a journal copy: the store keeps what it has, and caches new data in memory (data.bin must not grow,
    // or the damaged entry could point at new bytes)
    const logs = [];
    const a = memStore(v1.files, { data: img.data, journal: torn }, { log: (l) => logs.push(l) }, { journal: { limit: torn.length }, data: { limit: img.data.length } });
    assert.ok(logs.some((l) => /dropping 1 damaged/.test(l)), logs.join(String.fromCharCode(10)));
    assert.equal(checkBlocks(a, v1, { label: 'no quota' }), all - 1);
    assert.equal(a.stats().full, true);
    const id = v1.files.id('a.bin');
    const missing = [...Array(v1.files.blocks(id)).keys()].find((k) => !a.has(id, k));
    assert.equal(a.beginRun(id, missing, v1.files.blockLen(id, missing)).overflow, true);
    a.flush();
    const afterA = imageOf(a);
    assert.equal(afterA.journal.length, torn.length);
    assert.equal(afterA.data.length, img.data.length);

    // with room again, the next load drops the entry for good
    const again = [];
    const b = memStore(v1.files, afterA, { log: (l) => again.push(l) });
    assert.ok(again.some((l) => /dropping 1 damaged/.test(l)), again.join(String.fromCharCode(10)));
    assert.equal(b.stats().full, false);
    assert.equal(checkBlocks(b, v1, { label: 'with quota' }), all - 1);
    const third = [];
    assert.equal(checkBlocks(memStore(v1.files, imageOf(b), { log: (l) => third.push(l) }), v1, { label: 'third load' }), all - 1);
    assert.ok(!third.some((l) => /damaged/.test(l)), third.join(String.fromCharCode(10)));
  } finally {
    await ds.cleanup();
  }
});

// The copy of the journal runs out of quota halfway: what it wrote must not stay behind the entries appended later.
test('a journal copy cut short by the quota leaves nothing behind', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const logs = [];
    const two = memStore(v2.files, imageOf(one), { log: (l) => logs.push(l) });
    fill(two, v2, { skip: (id) => id === v2.files.id('b.bin') });
    const stored = checkBlocks(two, v2, { label: 'before' });
    two.journal.limit = two.journal.getSize() + 2048;   // room for some appends, not for a copy
    const r = await two.compact();
    assert.ok(logs.some((l) => /compaction abandoned/.test(l)), logs.join(String.fromCharCode(10)));
    assert.equal(r.after, r.before);
    assert.equal(checkBlocks(two, v2, { label: 'after' }), stored);
    fill(two, v2);   // b.bin: its entries are appended where the copy began
    const again = [];
    const back = memStore(v2.files, imageOf(two), { log: (l) => again.push(l) });
    assert.ok(!again.some((l) => /damaged/.test(l)), again.join(String.fromCharCode(10)));
    checkBlocks(back, v2, { all: true, label: 'reloaded' });
  } finally {
    await ds.cleanup();
  }
});

// The header reached the disk but its flush failed: the store cannot know which generation the next load will see.
// Entries appended under the old generation would then overwrite the new journal's entries.
test('after a journal commit of unknown outcome, nothing is appended to the journal', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const two = memStore(v2.files, imageOf(one));
    const bid = v2.files.id('b.bin');
    fill(two, v2, { skip: (id) => id === bid });
    const stored = checkBlocks(two, v2, { label: 'before' });
    const run = two.beginRun(bid, 0, v2.files.size(bid));   // on disk: begun before the failure
    const j = two.journal, write = j.write.bind(j), flush = j.flush.bind(j);
    let header = false;
    j.write = (v, o) => {
      header = o.at === 0;
      return write(v, o);
    };
    j.flush = () => {
      flush();
      if (header) throw quotaError();
    };
    assert.ok(two.compactStep() === false);   // the purge step: its header write lands, its flush throws
    assert.equal(two.stats().compacting, false);
    assert.equal(two.stats().full, true);
    run.write(v2.bytes(bid), 0);
    two.endRun(run);
    two.flush();
    checkBlocks(two, v2, { all: true, label: 'in session' });
    const back = memStore(v2.files, imageOf(two));   // the disk holds the new header
    assert.ok(checkBlocks(back, v2, { label: 'reloaded' }) >= stored, 'nothing stored before is lost');
    checkBlocks(memStore(v1.files, imageOf(two)), v1, { label: 'reloaded, v1' });
  } finally {
    await ds.cleanup();
  }
});

test('a full store of dead data compacts by itself, and new fetches go to disk again', async () => {
  const { ds, v1, v2 } = await twoVersions({ 'big.bin': 1500000, 'keep.bin': 200000 }, { 'big.bin': 1500000 });
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1);
    const img = imageOf(one);
    const logs = [];
    const store = memStore(v2.files, img, { autoCompact: true, maxBytes: img.data.length + 8192, log: (l) => logs.push(l) });
    const id = v2.files.id('big.bin'), bs = v2.files.blockSize;
    assert.equal(store.stats().full, false);
    assert.equal(store.stats().compacting, false);

    const run = store.beginRun(id, 0, 16 * bs);
    assert.equal(run.overflow, true, 'the run that hits the limit is cached in memory');
    run.write(v2.bytes(id).subarray(0, 16 * bs), 0);
    store.endRun(run);
    assert.equal(store.stats().compacting, true, logs.join('\n'));
    const r = await store.compact();
    assert.ok(r.after <= 200000 + 4 * bs, JSON.stringify(r));
    assert.equal(store.stats().full, false);
    checkBlocks(store, v2, { label: 'after' });

    const next = store.beginRun(id, 16, 16 * bs);
    assert.ok(!next.overflow, 'the next run lands on disk');
    next.write(v2.bytes(id).subarray(16 * bs, 32 * bs), 0);
    store.endRun(next);
    store.flush();
    const back = memStore(v2.files, imageOf(store));
    for (let b = 16; b < 32; b++) assert.ok(back.has(id, b), 'block ' + b + ' persisted');
    checkBlocks(back, v2, { label: 'reloaded' });
  } finally {
    await ds.cleanup();
  }
});

test('a big store that is mostly old versions keeps its live blocks', async () => {
  // A synthetic manifest: 70 MB, of which the 50 MB of old.bin change in v2.
  const MB = 1048576, hex = () => randomBytes(16).toString('hex');
  const keep = randomBytes(20 * MB), old = randomBytes(50 * MB), neu = randomBytes(50 * MB);
  const table = (oldHash) => new FileTable({ format: 'rangeplay-manifest@1', name: 'big', blockSize: 65536, files: [['keep.bin', keep.length, keepHash], ['old.bin', old.length, oldHash]] });
  const keepHash = hex();
  const v1 = version(table(hex()), { 'keep.bin': keep, 'old.bin': old });
  const v2 = version(table(hex()), { 'keep.bin': keep, 'old.bin': neu });
  const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
  fill(one, v1, { runBlocks: 16 });
  const img = imageOf(one);
  assert.ok(img.data.length > 64 * MB);

  const logs = [];
  const store = memStore(v2.files, img, { autoCompact: true, log: (l) => logs.push(l) });
  const kept = blocksOf(v2, ['keep.bin']);
  assert.equal(checkBlocks(store, v2, { label: 'loaded' }), kept, logs.join('\n'));
  assert.equal(store.stats().compacting, true);
  const r = await store.compact();
  assert.ok(r.after < 21 * MB, JSON.stringify(r));
  assert.equal(checkBlocks(store, v2, { label: 'compacted' }), kept);
  assert.equal(checkBlocks(memStore(v2.files, imageOf(store)), v2, { label: 'reloaded' }), kept);
});

// One dead block at the front, megabytes of live blocks behind it: compaction must not slide them all down a block at a
// time (each step rewrites the whole journal).
test('a small hole at the front of a big store takes a few steps', async (t) => {
  const MB = 1048576, hex = () => randomBytes(16).toString('hex');
  const live = randomBytes(6 * MB), dead = randomBytes(4096), liveHash = hex();
  const v1 = version(new FileTable({ format: 'rangeplay-manifest@1', name: 'f', blockSize: 4096, files: [['dead.bin', 4096, hex()], ['live.bin', live.length, liveHash]] }), { 'dead.bin': dead, 'live.bin': live });
  const v2 = version(new FileTable({ format: 'rangeplay-manifest@1', name: 'f', blockSize: 4096, files: [['live.bin', live.length, liveHash]] }), { 'live.bin': live });
  const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
  fill(one, v1, { runBlocks: 64 });
  const store = memStore(v2.files, imageOf(one), { compactStepBytes: 4 * MB });
  const dead0 = store.stats().deadBytes, journal0 = store.journal.getSize();
  assert.equal(dead0, 4096);
  const r = await store.compact();
  const written = store.journal.written;
  t.diagnostic(`${r.steps} steps, ${written} journal bytes written (journal: ${journal0} bytes), data.bin ${r.before} -> ${r.after}`);
  assert.ok(r.steps <= Math.ceil(dead0 / (4 * MB)) + 3, 'steps: ' + r.steps);
  assert.ok(written <= (r.steps + 1) * 2 * journal0, 'journal bytes written: ' + written);
  assert.equal(r.after, live.length);
  checkBlocks(store, v2, { all: true, label: 'after' });
  checkBlocks(memStore(v2.files, imageOf(store)), v2, { all: true, label: 'reloaded' });
});

// Two fetches reserved one after the other; the second ends first, and compaction runs while the first is still open.
test('compaction never writes into room reserved by a fetch still running', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, CHANGED);
  try {
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v2, { skip: (id) => id === v2.files.id('b.bin') || id === v2.files.id('c.bin') });
    const store = memStore(v2.files, imageOf(one), { compactStepBytes: 16384 });
    const [b, c] = [v2.files.id('b.bin'), v2.files.id('c.bin')];
    const r1 = store.beginRun(b, 0, v2.files.size(b));
    const r2 = store.beginRun(c, 0, v2.files.size(c));
    r2.write(v2.bytes(c), 0);
    store.endRun(r2);
    for (let i = 0; i < 8 && store.compactStep(); i++);
    r1.write(v2.bytes(b), 0);
    store.endRun(r1);
    while (store.compactStep());
    checkBlocks(store, v2, { all: true, label: 'in session' });
    store.flush();
    checkBlocks(memStore(v2.files, imageOf(store)), v2, { all: true, label: 'reloaded' });
  } finally {
    await ds.cleanup();
  }
});

// A fetch ends after the first step; its journal entries are not written yet when the next steps move its blocks. Then
// a new fetch lands where those blocks were.
test('blocks moved before their journal entries were written are found at their new place', async () => {
  const { ds, v1, v2 } = await twoVersions(SIZES, { 'sub/e.bin': 4096 * 5 + 7 });
  try {
    const [c, e] = [v2.files.id('c.bin'), v2.files.id('sub/e.bin')];
    const one = memStore(v1.files, { data: new Uint8Array(0), journal: new Uint8Array(0) });
    fill(one, v1, { skip: (id) => id === v1.files.id('c.bin') });
    const store = memStore(v2.files, imageOf(one));
    assert.ok(store.compactStep(), 'the first step');
    const run = store.beginRun(c, 0, v2.files.size(c));
    run.write(v2.bytes(c), 0);
    store.endRun(run);   // entries pending
    while (store.compactStep());
    fill(store, v2);   // the new sub/e.bin, at the end of data.bin
    checkBlocks(store, v2, { all: true, label: 'in session' });
    checkBlocks(memStore(v2.files, imageOf(store)), v2, { all: true, label: 'reloaded' });
  } finally {
    await ds.cleanup();
  }
});
