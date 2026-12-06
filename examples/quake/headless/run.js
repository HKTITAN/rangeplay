// Checks LibreQuake against the example's engine, headless: every map loads and runs, and every demo plays to its end.
//   node examples/quake/build-wasm.js && node examples/quake/build.js     (first: the patched engine source and the game)
//   node examples/quake/headless/run.js [--maps a,b] [--demos demo1,...]  (needs Emscripten: emcc on PATH, or EMSDK set)
// It compiles the same patched engine as wasm/quake.wasm, with headless.c in place of platform.c and Emscripten's
// NODERAWFS reading the game straight from examples/quake/.assets, then runs it under Node. Exits non-zero if a map
// fails to load or run, a demo fails to finish, the engine reports an error, or the game does not have its 54 maps.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SOURCES } from '../sources.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const quake = join(here, '..'), root = join(quake, '..', '..');
const qg = join(quake, '.build', 'quakegeneric', 'source'), assets = join(quake, '.assets');
const MAPS = 54, DEMOS = ['demo1', 'demo2', 'demo3'];

const { values } = parseArgs({ options: { maps: { type: 'string' }, demos: { type: 'string' } } });
if (!existsSync(join(qg, 'host.c')) || !existsSync(join(assets, 'id1', 'pak0.pak'))) {
  console.error('run node examples/quake/build-wasm.js and node examples/quake/build.js first');
  process.exit(1);
}

// The example's music, when it has it (cdaudio.c replaces cd_null.c); a map check then also decodes the map's track.
const music = existsSync(join(quake, 'cdaudio.c'));
const files = [...SOURCES.map((s) => join(qg, s + '.c')), join(qg, 'snd_null.c'), join(here, 'headless.c')];
if (music) files.push(join(quake, 'cdaudio.c'), join(quake, 'music_ogg.c'));
else files.push(join(qg, 'cd_null.c'));

const emsdk = process.env.EMSDK;
const emcc = emsdk ? join(emsdk, 'upstream', 'emscripten', process.platform === 'win32' ? 'emcc.exe' : 'emcc') : 'emcc';
const env = { ...process.env };
if (emsdk && !env.EM_CONFIG) env.EM_CONFIG = join(emsdk, '.emscripten');
const out = join(quake, '.build', 'headless');
await mkdir(out, { recursive: true });
const engine = join(out, 'quake-headless.cjs'); // CommonJS: the repository's package.json says "type": "module"
console.log('compiling ' + files.length + ' files with ' + emcc);
execFileSync(emcc, [
  ...files,
  '-I', qg, '-I', quake, '-I', join(root, 'native'), ...(music ? ['-I', join(quake, '.build', 'stb'), '-DHEADLESS_MUSIC'] : []),
  '-std=gnu99', '-O2', '-w',
  '-pthread', '-sPROXY_TO_PTHREAD', '-sEXIT_RUNTIME=1',   // the music decodes on a thread of its own, as in the demo
  '-sNODERAWFS', '-sENVIRONMENT=node',
  '-sINITIAL_MEMORY=256MB', '-sALLOW_MEMORY_GROWTH=0',
  '-sSTACK_SIZE=4MB', '-sDEFAULT_PTHREAD_STACK_SIZE=4MB',
  '-o', engine,
], { stdio: 'inherit', env });

// The maps: every maps/*.bsp in the paks and the loose deathmatch maps, without the ammo-box models (maps/b_*.bsp).
function pakMaps(path) {
  const pak = readFileSync(path);
  if (pak.toString('latin1', 0, 4) !== 'PACK') throw new Error(path + ': not a pak');
  const dir = pak.readInt32LE(4), len = pak.readInt32LE(8), names = [];
  for (let at = dir; at < dir + len; at += 64) names.push(pak.toString('latin1', at, at + 56).replace(/\0.*$/s, ''));
  return names;
}
const id1 = join(assets, 'id1');
const names = [
  ...readdirSync(id1).filter((f) => /^pak\d+\.pak$/.test(f)).flatMap((f) => pakMaps(join(id1, f))),
  ...(existsSync(join(id1, 'maps')) ? readdirSync(join(id1, 'maps')).map((f) => 'maps/' + f) : []),
];
const allMaps = [...new Set(names.filter((n) => /^maps\/[^/]+\.bsp$/i.test(n) && !/^maps\/b_/i.test(n)).map((n) => n.slice(5, -4)))].sort();
const maps = values.maps ? values.maps.split(',') : allMaps;
const demos = values.demos ? values.demos.split(',') : DEMOS;

let failed = 0;
if (!values.maps && allMaps.length !== MAPS) {
  console.log(`FAIL the game has ${allMaps.length} maps, expected ${MAPS}`);
  failed++;
}

function run(kind, list) {
  if (!list.length) return;
  const started = Date.now();
  const r = spawnSync(process.execPath, [engine, '-check', kind, ...list], { cwd: assets, encoding: 'utf8', maxBuffer: 256 << 20, timeout: 30 * 60 * 1000 });
  const output = (r.stdout || '') + (r.stderr || '');
  const results = new Map();
  for (const line of output.split('\n')) {
    const m = /^CHECK (map|demo) (\S+) (ok|FAIL)(.*)$/.exec(line);
    if (m) {
      results.set(m[2], m[3] === 'ok');
      console.log(`${m[3] === 'ok' ? 'ok  ' : 'FAIL'} ${kind} ${m[2]}${m[4]}`);
    }
  }
  // the engine's own errors: a Host_Error ends a demo early, as if it had finished
  const errors = output.split('\n').filter((l) => /Host_Error|Sys_Error|SV_Error|Aborted\(|RuntimeError/.test(l));
  for (const e of errors) console.log('     ' + e.trim().slice(0, 300));
  const missing = list.filter((n) => !results.has(n));
  for (const n of missing) console.log(`FAIL ${kind} ${n}: not reached (the engine stopped)`);
  const bad = [...results.values()].filter((ok) => !ok).length + missing.length + (errors.length ? 1 : 0);
  if (r.status !== 0 && !bad) console.log(`FAIL ${kind}s: the engine exited with ${r.status}`);
  failed += bad || (r.status !== 0 ? 1 : 0);
  if (bad || r.status !== 0) console.log(output.split('\n').slice(-40).map((l) => l.slice(0, 300)).join('\n'));
  const passed = [...results.values()].filter(Boolean).length;
  console.log(`${kind}s: ${passed} of ${list.length} passed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

run('map', maps);
run('demo', demos);
console.log(failed ? `headless: ${failed} failed` : 'headless: all passed');
process.exit(failed ? 1 : 0);
