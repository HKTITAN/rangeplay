// Persistent block store in the Origin Private File System.
//
// data.bin grows at its end: a fetch reserves room there and the response body is streamed into it chunk by chunk.
// journal.bin records where each block went, written only after the data it points to has been flushed, so a crash
// can lose recent blocks but never index garbage. Entries are keyed by the file's content hash, not its id: after a new
// manifest, blocks of files whose bytes did not change are still valid.
//
// journal.bin, little-endian:
//   32-byte header  [u32 magic "RPJ1"][u32 format 2][u32 block size][u32 generation][16 bytes reserved]
//   32-byte entries [u32 key lo][u32 key hi][u32 block][u32 bytes][u32 offset lo][u32 offset hi][u32 generation][u32 check]
// Entries are 32 bytes so that none straddles a 4 KB page (a torn write cannot leave half an entry that looks whole),
// and carry a checksum and the store's generation (a new one at every reset and every journal replacement), so entries
// of an older generation that a crash left behind are never trusted.
//
// The journal is replaced atomically: the new entries (new generation) are written behind the old ones and flushed,
// then the header switches to the new generation (the commit), then the entries are copied to the front and the file
// is truncated. A crash before the commit keeps the old journal, after it the new one; either is complete. Without
// room for that copy, nothing is replaced (overwriting the entries in use could lose every cached block in a crash).
//
// Compaction reclaims the space of blocks no manifest entry uses any more, in place (no second file: it is most needed
// when the store is near its quota). First a step that only rewrites the journal without the dead entries (a rollback
// to the old manifest must not find entries pointing at overwritten bytes). Then each step moves the highest live
// blocks (up to compactStepBytes) down into the lowest holes as they were when the step began (never into room a fetch
// still holds; holes with only such room behind them wait for it), flushes, and replaces the journal; the last step
// truncates data.bin. Steps are synchronous and scheduled one per task, so reads are served between them and always
// see a committed layout. It starts on load when enough of the store is dead, when the store becomes full, or by
// compact(); close() stops it, and the next owner of the store starts over (blocks already moved stay put).
//
// Works on anything shaped like FileSystemSyncAccessHandle (read/write with {at}, getSize, truncate, flush, close),
// which is how the tests run it on Node files.

import { MemoryStore } from './store-memory.js';

const MAGIC = 0x314a5052;   // "RPJ1"
const FORMAT = 2;
const HEADER = 32;
const ENTRY = 32;
const MB = 1048576;

function checksum(words) {
  let h = 0x811c9dc5;
  for (let i = 0; i < 7; i++) {
    h = Math.imul(h ^ words[i], 0x01000193);
    h ^= h >>> 15;
  }
  return h >>> 0;
}

export class OpfsStore {
  constructor({
    files, data, journal, maxBytes = Infinity, overflowBytes = 128 * MB, log = () => {}, release = null,
    compactMinDeadBytes = 16 * MB, compactDeadRatio = 0.25, compactStepBytes = 4 * MB, autoCompact = true,
  }) {
    this.files = files;
    this.bs = files.blockSize;
    this.data = data;
    this.journal = journal;
    this.maxBytes = maxBytes;
    this.log = log;
    this.release = release;
    this.kind = 'opfs';
    this.index = new Map();   // block key -> offset in data.bin
    this.pending = [];        // journal entries whose data is not flushed yet
    this.end = 0;
    this.journalEnd = HEADER;
    this.generation = 0;
    this.full = false;
    this.closed = false;
    this.runs = new Set();    // runs on disk between beginRun and endRun/abortRun: compaction leaves their room alone
    this.runBytes = 0;
    this.purge = false;       // the journal may point into holes: the next compaction step rewrites it first
    this.damaged = false;     // load found bad entries and could not drop them: data.bin must not grow
    this.journalStuck = false;   // a journal commit failed halfway: no more journal writes this session
    this.compaction = null;
    this.compactMinDeadBytes = compactMinDeadBytes;
    this.compactDeadRatio = compactDeadRatio;
    this.compactStepBytes = compactStepBytes;
    this.autoCompact = autoCompact;
    this.flushTimer = 0;
    this.readIntoShared = true;
    this.overflow = new MemoryStore({ files, maxBytes: overflowBytes });   // used once the disk store is full
    // objects with identical bytes share their cached blocks (store ids: packed files have none, their pack has one)
    this.byContent = new Map();
    this.contentKeys = new Uint32Array(files.objects * 2);   // [lo, hi] per store id (compaction needs them per block)
    for (let id = 0; id < files.objects; id++) {
      if (files.packed(id)) continue;
      const [lo, hi] = files.contentKey(id), k = hi + ':' + lo;
      this.contentKeys[id * 2] = lo;
      this.contentKeys[id * 2 + 1] = hi;
      if (!this.byContent.has(k)) this.byContent.set(k, []);
      this.byContent.get(k).push(id);
    }
    this.#load();
  }

  key(id, block) {
    return id * 4294967296 + block;
  }

  #load() {
    const head = new DataView(new ArrayBuffer(HEADER));
    let ok = false;
    if (this.journal.getSize() >= HEADER) {
      this.journal.read(new Uint8Array(head.buffer), { at: 0 });
      ok = head.getUint32(0, true) === MAGIC && head.getUint32(4, true) === FORMAT && head.getUint32(8, true) === this.bs && head.getUint32(12, true) !== 0;
    }
    if (!ok) return this.reset();
    this.generation = head.getUint32(12, true);

    const dataSize = this.data.getSize();
    const n = Math.floor((this.journal.getSize() - HEADER) / ENTRY);
    const buf = new Uint8Array(n * ENTRY);
    if (n) this.journal.read(buf, { at: HEADER });
    const words = new Uint32Array(buf.buffer);

    const good = [];
    for (let i = 0; i < n; i++) {
      const w = words.subarray(i * 8, i * 8 + 8);
      const block = w[2], bytes = w[3], at = w[4] + w[5] * 4294967296;
      if (w[6] !== this.generation || w[7] !== checksum(w) || !bytes || bytes > this.bs || at + bytes > dataSize) continue;
      good.push({ lo: w[0], hi: w[1], block, bytes, at });
      const ids = this.byContent.get(w[1] + ':' + w[0]);
      if (!ids) continue;   // a file of another version: dead space (kept in the journal until a compaction)
      for (const id of ids) {
        if (block >= this.files.blocks(id) || bytes !== this.files.blockLen(id, block)) continue;
        this.index.set(this.key(id, block), at);
      }
    }
    this.end = dataSize;
    this.journalEnd = HEADER + n * ENTRY;
    const live = this.#live();
    this.storedBytes = 0;
    for (const e of live) this.storedBytes += e.bytes;
    if (good.length < n) {
      // Torn or stale entries: replace the journal without them, so they cannot come back once data.bin grows again.
      this.log('[store] dropping ' + (n - good.length) + ' damaged journal entries');
      try {
        this.#replaceJournal(good);
      } catch (e) {
        // Keep what is cached, but let nothing new land in data.bin: growing it could revive the bad entries.
        this.log('[store] journal rewrite failed (' + e.message + '): caching new data in memory');
        this.damaged = true;
        this.full = true;
      }
    }
    if (this.end >= this.maxBytes) this.full = true;
    this.log('[store] ' + live.length + ' blocks (' + (this.storedBytes / MB).toFixed(1) + ' MB) cached from earlier visits');
    const dead = this.#deadBytes();
    if (this.autoCompact && ((dead >= this.compactMinDeadBytes && dead >= this.compactDeadRatio * dataSize) || (this.full && dead >= MB))) {
      this.log('[store] ' + (dead / MB).toFixed(1) + ' MB of ' + (dataSize / MB).toFixed(1) + ' MB belong to old versions: compacting');
      this.compact();
    }
  }

  // Live blocks, one per offset in data.bin (files with identical bytes share them), in offset order.
  #live() {
    const byAt = new Map();
    for (const [k, at] of this.index) {
      let e = byAt.get(at);
      if (!e) {
        const id = Math.floor(k / 4294967296), block = k % 4294967296, lo = this.contentKeys[id * 2], hi = this.contentKeys[id * 2 + 1];
        byAt.set(at, (e = { lo, hi, block, bytes: this.files.blockLen(id, block), at, keys: [] }));
      }
      e.keys.push(k);
    }
    return [...byAt.values()].sort((a, b) => a.at - b.at);
  }

  #deadBytes() {
    return Math.max(0, this.end - this.storedBytes - this.runBytes);
  }

  #header(generation) {
    const head = new DataView(new ArrayBuffer(HEADER));
    head.setUint32(0, MAGIC, true);
    head.setUint32(4, FORMAT, true);
    head.setUint32(8, this.bs, true);
    head.setUint32(12, generation, true);
    return new Uint8Array(head.buffer);
  }

  // Replaces the journal with `entries` ({ lo, hi, block, bytes, at }) under a new generation, atomically. Every byte
  // they point at must already be flushed. The new entries go behind the old ones, then the header switches generation:
  // the commit. Throws if the commit did not happen; a failure after it is logged (the next load cleans up).
  #replaceJournal(entries) {
    if (this.journalStuck) throw new Error('the journal is not writable');
    const n = entries.length, size = n * ENTRY, words = new Uint32Array(n * 8);
    let g;
    do g = (Math.random() * 0xfffffffe + 1) >>> 0; while (g === this.generation);
    entries.forEach((e, i) => {
      const w = words.subarray(i * 8, i * 8 + 8);
      w[0] = e.lo;
      w[1] = e.hi;
      w[2] = e.block;
      w[3] = e.bytes;
      w[4] = e.at % 4294967296;
      w[5] = Math.floor(e.at / 4294967296);
      w[6] = g;
      w[7] = checksum(w);
    });
    const bytes = new Uint8Array(words.buffer), used = this.journalEnd;
    // behind every entry of the current generation, and behind where the front copy will end
    const tail = Math.max(used, HEADER + size);
    try {
      if (n) this.journal.write(bytes, { at: tail });
      this.journal.flush();
    } catch (e) {
      // No room for the copy (quota): the old journal stands. Drop what got written, so later entries follow without a gap.
      this.#trimJournal(used);
      throw e;
    }
    try {
      this.journal.write(this.#header(g), { at: 0 });
      this.journal.flush();
    } catch (e) {
      // Committed or not, nobody can tell: append nothing more (it could land under either generation).
      this.journalStuck = true;
      this.full = true;
      this.pending.length = 0;
      this.log('[store] journal commit failed (' + e.message + '): no more journal writes, caching new data in memory');
      throw e;
    }
    this.generation = g;
    this.damaged = false;
    this.journalEnd = tail + size;
    try {
      if (n) this.journal.write(bytes, { at: HEADER });
      this.journal.flush();
    } catch (e) {
      this.log('[store] journal cleanup failed (' + e.message + '): finished at the next start');
      return;
    }
    this.journalEnd = HEADER + size;
    try {
      this.journal.truncate(HEADER + size);
      this.journal.flush();
    } catch (e) {
      this.log('[store] journal cleanup failed (' + e.message + '): finished at the next start');
    }
  }

  // A replacement failed before its commit: drop whatever it wrote behind the entries in use, so that entries appended
  // later follow them without a gap.
  #trimJournal(end) {
    try {
      if (this.journal.getSize() > end) {
        this.journal.truncate(end);
        this.journal.flush();
      }
    } catch {}
  }

  // Starts an empty store. The journal goes first: a crash before the data is truncated leaves dead bytes, never
  // entries that point into new data.
  reset() {
    this.index.clear();
    this.pending.length = 0;
    this.purge = false;
    this.generation = (Math.random() * 0xfffffffe + 1) >>> 0;
    this.journal.truncate(0);
    this.journal.write(this.#header(this.generation), { at: 0 });
    this.journal.flush();
    this.data.truncate(0);
    this.data.flush();
    this.end = 0;
    this.journalEnd = HEADER;
    this.storedBytes = 0;
    this.full = false;
  }

  // Only the in-memory overflow evicts.
  pin(id, first, last) {
    this.overflow.pin(id, first, last);
  }

  unpin(id, first, last) {
    this.overflow.unpin(id, first, last);
  }

  has(id, block) {
    const k = this.key(id, block);
    return this.index.has(k) || this.overflow.index.has(k);
  }

  beginRun(id, firstBlock, bytes) {
    if (this.full || this.end + bytes > this.maxBytes) {
      this.#becameFull();
      const run = this.overflow.beginRun(id, firstBlock, bytes);
      run.overflow = true;
      return run;
    }
    const run = { id, firstBlock, bytes, at: this.end, failed: null };
    this.end += bytes;
    this.runs.add(run);
    this.runBytes += bytes;
    run.write = (chunk, pos) => {
      if (run.failed) return;
      try {
        this.data.write(chunk, { at: run.at + pos });
      } catch (e) {
        // Quota exceeded or the disk is full: this run is lost, later runs go to memory.
        run.failed = e;
        this.log('[store] write failed (' + e.message + '): caching in memory from now on');
        this.#becameFull();
      }
    };
    return run;
  }

  // Later runs go to memory. Space held by old versions is reclaimed meanwhile, if there is enough of it.
  #becameFull() {
    if (this.full) return;
    this.full = true;
    if (this.autoCompact && !this.closed && !this.journalStuck && !this.compaction && this.#deadBytes() >= MB) {
      this.log('[store] full, ' + (this.#deadBytes() / MB).toFixed(1) + ' MB of it old versions: compacting');
      this.compact();
    }
  }

  #settle(run) {
    if (!this.runs.delete(run)) return;
    this.runBytes -= run.bytes;
    const c = this.compaction;
    if (c?.waiting) {
      // the compaction waited for the runs behind a hole: they are done (or gone)
      c.waiting = false;
      if (c.tick && !c.timer) c.timer = setTimeout(c.tick, 0);
    }
  }

  endRun(run) {
    if (run.overflow) return this.overflow.endRun(run);
    this.#settle(run);
    if (run.failed) throw run.failed;
    const n = Math.ceil(run.bytes / this.bs);
    const [lo, hi] = this.files.contentKey(run.id);
    const same = this.byContent.get(hi + ':' + lo) || [run.id];
    for (let k = 0; k < n; k++) {
      const block = run.firstBlock + k, at = run.at + k * this.bs, len = this.files.blockLen(run.id, block);
      const before = this.index.get(this.key(run.id, block));
      if (before !== undefined && before !== at) {
        // fetched twice: the older copy is dead, but the journal still points at it
        this.storedBytes -= len;
        this.purge = true;
      }
      for (const id of same) this.index.set(this.key(id, block), at);
      this.pending.push(lo, hi, block, len, at);
    }
    this.storedBytes += run.bytes;
    this.#scheduleFlush();
  }

  // A fetch failed: give its reserved room back if nothing was reserved after it.
  abortRun(run) {
    if (run.overflow) return;
    this.#settle(run);
    run.failed ||= new Error('fetch aborted');   // chunks still arriving from cancelled slices are ignored
    if (run.at + run.bytes === this.end) this.end = run.at;
  }

  // ---- compaction ----

  // Runs one bounded step of a compaction (starting one if none runs). Returns true while more work remains.
  compactStep() {
    if (this.closed) return false;
    const c = (this.compaction ||= this.#startCompaction());
    let more;
    try {
      more = this.#step(c);
    } catch (e) {
      this.#finish(c, 'abandoned (' + e.message + ')');
      return false;
    }
    if (!more) this.#finish(c, null);
    return more;
  }

  // Runs steps, one per task, until the store is compact (or the compaction is abandoned or the store closed).
  // Resolves to { before, after, steps }: the sizes of data.bin.
  compact() {
    if (this.compaction?.promise) return this.compaction.promise;
    if (this.closed) return Promise.resolve({ before: 0, after: 0, steps: 0 });
    const c = (this.compaction ||= this.#startCompaction());
    c.promise = new Promise((resolve) => (c.resolve = resolve));
    c.tick = () => {
      c.timer = 0;
      if (this.compaction === c && this.compactStep() && !c.waiting) c.timer = setTimeout(c.tick, 0);
    };
    c.timer = setTimeout(c.tick, 0);
    return c.promise;
  }

  #startCompaction() {
    this.purge = true;
    return { steps: 0, before: this.data.getSize(), promise: null, resolve: null, tick: null, timer: 0, waiting: false };
  }

  #finish(c, problem) {
    if (c.timer) clearTimeout(c.timer);
    this.compaction = null;
    let after = c.before;
    try {
      after = this.data.getSize();
    } catch {}
    if (problem) {
      this.log('[store] compaction ' + problem);
    } else {
      if (this.end < this.maxBytes && !this.damaged && !this.journalStuck) this.full = false;
      this.log('[store] compacted: ' + (c.before / MB).toFixed(1) + ' MB -> ' + (after / MB).toFixed(1) + ' MB in ' + c.steps + ' steps');
    }
    c.resolve?.({ before: c.before, after, steps: c.steps });
  }

  #step(c) {
    c.waiting = false;
    this.flush();   // entries of finished runs go to the journal now: this step may move their blocks
    c.steps++;
    const live = this.#live();
    if (this.purge) {
      // Drop entries that point at dead blocks before any of them can be overwritten. No data moves in this step.
      this.data.flush();
      this.#replaceJournal(live);
      this.purge = false;
      return true;
    }
    // Holes: what lies between live blocks and the room of runs still being fetched, lowest first.
    const used = live.concat([...this.runs]).sort((a, b) => a.at - b.at), holes = [];
    let end = 0;
    for (const e of used) {
      if (e.at > end) holes.push({ at: end, to: e.at });
      end = Math.max(end, e.at + e.bytes);
    }
    // The highest live blocks (as many as the holes below them hold, at most compactStepBytes) go into the lowest holes
    // as they were when this step began, in offset order (a file's blocks stay together), each only to a place below
    // where it is now.
    const top = live.length ? live[live.length - 1].at : 0;
    let room = 0;
    for (const x of holes) if (x.at < top) room += Math.min(x.to, top) - x.at;
    let first = live.length;
    for (let budget = 0; first > 0 && budget < Math.min(room, this.compactStepBytes);) budget += live[--first].bytes;
    const moves = [];
    for (let i = first, h = 0, pos = holes[0]?.at; i < live.length && h < holes.length; i++) {
      const e = live[i];
      while (h < holes.length && pos + e.bytes > holes[h].to) pos = holes[++h]?.at;
      if (h >= holes.length) break;
      if (pos + e.bytes > e.at) continue;
      moves.push({ e, to: pos });
      pos += e.bytes;
    }
    if (!moves.length) {
      // Room behind a hole held by runs still being fetched: wait until one of them ends (compactStep() returns true
      // meanwhile; compact() schedules no step until then).
      let lastRun = -1;
      for (const r of this.runs) lastRun = Math.max(lastRun, r.at);
      if (holes.some((x) => x.to - x.at >= this.bs && x.at < lastRun)) {
        c.waiting = true;
        return true;
      }
      // Nothing left to move down: cut data.bin behind the last block (or run still being fetched).
      if (this.data.getSize() > end) {
        this.data.truncate(end);
        this.data.flush();
      }
      this.end = end;
      return false;
    }
    // Copy: one write per run of consecutive destinations, reading consecutive sources at once.
    for (let i = 0; i < moves.length;) {
      let j = i, len = moves[i].e.bytes;
      while (j + 1 < moves.length && moves[j + 1].to === moves[j].to + moves[j].e.bytes) len += moves[++j].e.bytes;
      const buf = new Uint8Array(len);
      for (let k = i, p = 0; k <= j;) {
        let m = k, n = moves[k].e.bytes;
        while (m + 1 <= j && moves[m + 1].e.at === moves[m].e.at + moves[m].e.bytes) n += moves[++m].e.bytes;
        const got = this.data.read(buf.subarray(p, p + n), { at: moves[k].e.at });
        if (got !== n) throw new Error('read ' + got + ' of ' + n + ' bytes');
        p += n;
        k = m + 1;
      }
      this.data.write(buf, { at: moves[i].to });
      i = j + 1;
    }
    this.data.flush();
    const dest = new Map(moves.map((m) => [m.e, m.to]));
    this.#replaceJournal(live.map((e) => (dest.has(e) ? { ...e, at: dest.get(e) } : e)));
    // committed: reads go to the new copies, and the old ones are holes from now on
    for (const [e, at] of dest) for (const k of e.keys) this.index.set(k, at);
    return true;
  }

  // Copies [offset, offset + length) of file id into dst (a Uint8Array, may be shared memory) at dstOffset.
  // Returns length, or -1 if a block is missing.
  read(id, offset, length, dst, dstOffset) {
    const bs = this.bs;
    for (let b = Math.floor(offset / bs), last = Math.floor((offset + length - 1) / bs); b <= last; b++) {
      if (!this.has(id, b)) return -1;
    }
    let done = 0;
    while (done < length) {
      const pos = offset + done, block = Math.floor(pos / bs);
      const at = this.index.get(this.key(id, block));
      if (at === undefined) {
        // in the overflow cache: copy this block's part from memory
        const n = Math.min(length - done, (block + 1) * bs - pos);
        if (this.overflow.read(id, pos, n, dst, dstOffset + done) < 0) return -1;
        done += n;
        continue;
      }
      // extend while the following blocks are stored right behind this one
      let n = Math.min(length - done, (block + 1) * bs - pos);
      for (let b = block + 1; done + n < length; b++) {
        if (this.index.get(this.key(id, b)) !== at + (b - block) * bs) break;
        n += Math.min(length - done - n, bs);
      }
      this.#readAt(dst, dstOffset + done, n, at + (pos - block * bs));
      done += n;
    }
    return length;
  }

  #readAt(dst, dstOffset, n, at) {
    let got;
    if (this.readIntoShared) {
      try {
        got = this.data.read(dst.subarray(dstOffset, dstOffset + n), { at });
      } catch (e) {
        // Some engines refuse views on shared memory here: go through a private buffer from now on.
        this.readIntoShared = false;
        this.log('[store] reading into shared memory failed (' + e.message + '): copying through a buffer');
      }
    }
    if (!this.readIntoShared) {
      const tmp = new Uint8Array(n);
      got = this.data.read(tmp, { at });
      dst.set(tmp, dstOffset);
    }
    if (got !== n) throw new Error('store read returned ' + got + ' of ' + n + ' bytes');
  }

  #scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = 0;
      this.flush();
    }, 1000);
  }

  // Data first, then the journal entries that point at it.
  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = 0;
    }
    if (!this.pending.length) return;
    if (this.journalStuck) {
      this.pending.length = 0;
      return;
    }
    const p = this.pending, n = p.length / 5;
    const words = new Uint32Array(n * 8);
    for (let i = 0; i < n; i++) {
      const w = words.subarray(i * 8, i * 8 + 8), at = p[i * 5 + 4];
      w[0] = p[i * 5];          // key lo
      w[1] = p[i * 5 + 1];      // key hi
      w[2] = p[i * 5 + 2];      // block
      w[3] = p[i * 5 + 3];      // bytes
      w[4] = at % 4294967296;
      w[5] = Math.floor(at / 4294967296);
      w[6] = this.generation;
      w[7] = checksum(w);
    }
    this.pending.length = 0;
    try {
      this.data.flush();
      this.journal.write(new Uint8Array(words.buffer), { at: this.journalEnd });
      this.journal.flush();
      this.journalEnd += n * ENTRY;
    } catch (e) {
      this.log('[store] journal write failed: ' + e.message);
    }
  }

  stats() {
    return {
      kind: this.kind, bytes: this.storedBytes, blocks: this.index.size, persistent: true, full: this.full, overflowBytes: this.overflow.bytes,
      deadBytes: this.#deadBytes(), compacting: !!this.compaction,
    };
  }

  // keepLock: return the lock's release function instead of releasing it (to delete the files first).
  close({ keepLock = false } = {}) {
    if (this.compaction) this.#finish(this.compaction, 'stopped: the store is closing');
    this.closed = true;
    this.flush();
    try {
      this.data.close();
      this.journal.close();
    } catch {}
    this.overflow.close();
    const release = this.release || (() => {});
    this.release = null;
    if (keepLock) return release;
    release();
    return null;
  }
}

// Opens the store in OPFS (dedicated workers only: sync access handles). Resolves to null when it cannot: no OPFS,
// another tab holds it (Web Locks), or the handles stay locked.
export async function openOpfsStore({ files, name = files.name, lockTimeoutMs = 2000, log = () => {}, maxBytes, overflowBytes } = {}) {
  if (!globalThis.navigator?.storage?.getDirectory) return null;
  const release = await lockStore(name, lockTimeoutMs);
  if (release === null) {
    log('[store] another tab is using the cache: caching in memory');
    return null;
  }
  let data = null, journal = null;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('rangeplay', { create: true })).getDirectoryHandle(safeName(name), { create: true });
    data = await openHandle(dir, 'data.bin');
    journal = await openHandle(dir, 'journal.bin');
    if (maxBytes === undefined && navigator.storage.estimate) {
      const { quota = 0, usage = 0 } = await navigator.storage.estimate();
      maxBytes = quota ? Math.max(0, quota - usage + data.getSize()) * 0.8 : Infinity;
    }
    return new OpfsStore({ files, data, journal, maxBytes, overflowBytes, log, release });
  } catch (e) {
    try { data?.close(); journal?.close(); } catch {}
    release();
    log('[store] OPFS unavailable (' + e.message + '): caching in memory');
    return null;
  }
}

// Takes the store's lock (for deleting it while no tab uses it). Resolves to the release function, or null.
export function lockStore(name, timeoutMs = 2000) {
  return acquireLock('rangeplay-store:' + name, timeoutMs);
}

// Deletes the persistent store of `name`. The caller must hold its lock (see close({ keepLock }) and lockStore()).
export async function deleteOpfsStore(name) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('rangeplay', { create: true });
  await dir.removeEntry(safeName(name), { recursive: true }).catch((e) => {
    if (e.name !== 'NotFoundError') throw e;
  });
}

function safeName(name) {
  return String(name).replace(/[^\w.-]+/g, '_').slice(0, 100) || 'default';
}

// A reload can find the previous page's handles still open for a moment: retry briefly.
async function openHandle(dir, name) {
  const fh = await dir.getFileHandle(name, { create: true });
  for (let attempt = 0; ; attempt++) {
    try {
      return await fh.createSyncAccessHandle();
    } catch (e) {
      if (e.name !== 'NoModificationAllowedError' || attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// Holds a Web Lock for as long as this worker lives (or until release()). Resolves to the release function, or null if
// the lock stayed taken for timeoutMs. Without Web Locks: a no-op release.
function acquireLock(name, timeoutMs) {
  if (!globalThis.navigator?.locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    navigator.locks
      .request(name, { signal: ac.signal }, () => {
        clearTimeout(timer);
        return new Promise((release) => resolve(release));
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}
