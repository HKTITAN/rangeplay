# Freedoom: a complete game, streamed

The Doom engine, compiled from C to WebAssembly with Emscripten, plays [Freedoom](https://freedoom.github.io/), a
complete free game: Phase 1 has 36 levels and Phase 2 has 32. Every WAD read the engine makes goes through
`rp_read`, so the game data streams from the CDN as the engine asks for it, instead of being downloaded whole before
the first frame. That whole-download approach is what the engine's stock Emscripten port does with `--preload-file`.

This is the example to read if you are bringing a native engine to rangeplay. The engine itself is unchanged.
Everything rangeplay-specific is in one file:

- **[platform.c](platform.c):** the engine's platform layer. It provides the WAD file class (open and read through
  `rp_read`), frame output through the command ring, sound effects through the audio ring, keyboard and
  pointer-locked mouse input from the input ring, and the clock. The sound effects come from an 8-channel 48 kHz
  mixer; sounds load from the WAD the first time they play.
- **[music.c](music.c):** the music. Freedoom's songs are MIDI files (Doom's own MUS format plays too). A small
  sequencer plays them on an emulated OPL3, the FM chip of the Sound Blaster cards Doom was made for, with the
  instruments from the WAD's `GENMIDI` lump. The chip is [Nuked OPL3](https://github.com/nukeykt/Nuked-OPL3), compiled
  in. The music renders inside the sound-effects mixer and goes into the same audio ring, so the page's volume, mute
  and start-on-first-gesture apply to both, and the song advances only as audio is played. The game's Music Volume
  setting works as in Doom.
- **[engine.js](engine.js):** the engine worker. It loads the Emscripten module, hands its memory to rangeplay's
  workers (`attachWasm`), registers the manifest's files with the engine, and calls `main()`.
- **[gpu.js](gpu.js):** uploads each frame to a texture and draws it at 4:3 (WebGPU, or a 2D canvas).
- **[main.js](main.js):** the page. It uses a recorded boot set (`bootset-1.json`, `bootset-2.json`), then installs
  the rest of the game in the background (`io: { backgroundFill: [iwad] }`).

## What happens on a first visit

1. The page starts the IO worker. It begins fetching the boot set at once: the 14.7 MB of the WAD that the engine
   reads between start-up and the first demo level, as about 1,200 ranges.
2. In parallel, the 405 KB engine downloads and compiles, and `main()` starts on a pthread.
3. The engine mounts the WAD (header and lump directory), then reads palettes, textures, sprites, the status bar and
   the first level, about 2,600 reads in all. Reads the boot set has already brought are served from the cache;
   the rest block their thread until their bytes arrive.
4. Once the boot set is in, the rest of the WAD downloads at low priority. Reads the engine blocks on always go
   first.

Return visits read everything from the cache on the device.

Without the boot set (`?nobootset=1`), those 2,600 start-up reads are one network round trip each. On a link with
40 ms of latency, that is most of a minute before the first frame.

## Build

```bash
node examples/freedoom/build.js
```

This downloads Freedoom 0.13.0 (SHA-256 checked), extracts the WADs and packs them into `dist/`.

```bash
node examples/freedoom/build-wasm.js
```

This rebuilds `wasm/doom.js` and `wasm/doom.wasm` (needs Emscripten; set `EMSDK`). It fetches doomgeneric at a pinned
commit and two Nuked OPL3 files at a pinned commit (SHA-256 checked), and compiles them with `platform.c` and
`music.c`. The output is committed, so the demo builds without Emscripten.

## Lessons from the port

- **`aligned_alloc` returns NULL when the size is not a multiple of the alignment.** The input ring (8,224 bytes) and
  later the audio ring were set up at address 0, on top of the module's static data. Things worked by luck until the
  audio ring overwrote a function table and the engine died with `function signature mismatch`. A build with
  `-fsanitize=undefined` (`DEBUG_WASM=ubsan node examples/freedoom/build-wasm.js`) pointed straight at the null store.
  `rp_alloc` rounds the size up, and `attachWasm` now refuses address 0.
- **`emscripten_get_now()` counts from the Unix epoch in threaded builds.** Cast to a 32-bit millisecond counter, it
  saturates, so the engine's clock stops and it waits forever for its first tic. Count from the first call instead.
- **Why an OPL3 and not a SoundFont.** A General MIDI SoundFont small enough to stream is still several megabytes, and
  it would be one more file to fetch before the first note. The OPL3 needs no samples: its instruments are 36 bytes
  each and already in the WAD, which ships a bank made for it. The emulator adds 23 KB to the engine, and it is the
  sound the game was composed for. One detail to copy if you write your own: DMX, Doom's sound library, played every
  note an octave above its MIDI number, and `GENMIDI` banks (Freedoom's too) are tuned with that in mind.
- **Check the sound, not just the samples.** `game.audio()` reports frames played, underruns and the peak level that
  reached the worklet.
- **Find hangs with `game.debug()`.** It shows what the IO worker and GPU worker see in shared memory: whether an
  engine thread waits on a read, and whether frames are being submitted and drawn.

## Licenses

- Freedoom's data is BSD-3-Clause (see [COPYING](https://github.com/freedoom/freedoom/blob/master/COPYING.adoc)). The
  build copies its `COPYING.txt` and `CREDITS.txt` next to the data it serves.
- The Doom engine source is GPL-2.0 (id Software; [doomgeneric](https://github.com/ozkl/doomgeneric) by ozkl, based
  on Chocolate Doom). The compiled `wasm/doom.wasm` is therefore GPL-2.0. Its source is doomgeneric at commit
  `dcb7a8dbc7a16ce3dda29382ac9aae9d77d21284` plus `platform.c`, `music.c` and Nuked OPL3, and `build-wasm.js`
  reproduces it.
- [Nuked OPL3](https://github.com/nukeykt/Nuked-OPL3) (nukeykt) is LGPL-2.1-or-later, compiled in from commit
  `765ec962e473aeb767e4cba74ffdc8f588ffbfe8`; the LGPL allows it in the GPL-2.0 program.
- `platform.c`, `music.c`, `engine.js`, `gpu.js`, `main.js` and the build scripts are MIT, like the rest of rangeplay.
