/* Ogg Vorbis music for the Quake example: decodes one track at a time on its own thread, into a buffer the sound driver
 * (platform.c) mixes from.
 *
 * The track is opened with fopen, which platform.c wraps: a game file opens as a stdio stream whose reads are rp_reads,
 * so the music streams from the store like every other game file, and blocks only this thread while a part of the
 * track is still downloading. The decoder is stb_vorbis (Sean Barrett, public domain or MIT), fetched by build-wasm.js.
 * No Quake headers here: they define true and false in ways stb_vorbis does not expect.
 *
 * MIT-licensed like the rest of rangeplay; the program it is linked into is GPL-2.0, like the engine.
 */
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#define STB_VORBIS_NO_PUSHDATA_API
#define STB_VORBIS_MAX_CHANNELS 2
#include "stb_vorbis.c"

#include "music_ogg.h"

#define RING_FRAMES 65536 /* 1.5 s at 44.1 kHz: decoded ahead of the mixer */
#define CHUNK 2048        /* frames decoded at a time */

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_t thread;
static int started;

/* shared with the decoding thread, under the lock */
static float ring[RING_FRAMES * 2];
static uint32_t ring_read, ring_write; /* frames, wrapping */
static unsigned generation;            /* changes with every new track or stop: older decoded audio is dropped */
static FILE *pending;                  /* a track opened by music_ogg_play, for the thread to start decoding */
static int pending_loop, source_rate, playing;

/* used by the mixer only (the game thread) */
static int paused;
static double phase; /* position between the two buffered frames being interpolated, for resampling */

static void *decode(void *arg) {
  (void)arg;
  static float chunk[CHUNK * 2];
  stb_vorbis *v = NULL;
  int loop = 0, channels = 2;
  unsigned gen = 0;
  for (;;) {
    pthread_mutex_lock(&lock);
    FILE *next = pending;
    pending = NULL;
    if (next || gen != generation) {
      if (v) stb_vorbis_close(v);
      v = NULL;
      gen = generation;
      loop = pending_loop;
    }
    uint32_t room = RING_FRAMES - (ring_write - ring_read);
    pthread_mutex_unlock(&lock);

    if (next) {
      int err = 0;
      v = stb_vorbis_open_file(next, 1, &err, NULL); /* reads the headers: the first rp_reads of the track */
      pthread_mutex_lock(&lock);
      if (gen == generation) {
        if (v) {
          stb_vorbis_info info = stb_vorbis_get_info(v);
          source_rate = (int)info.sample_rate;
          channels = info.channels;
        } else {
          playing = 0;
        }
      }
      pthread_mutex_unlock(&lock); /* on failure stb_vorbis has closed the file */
      continue;
    }
    if (!v || room < CHUNK) {
      usleep(10000);
      continue;
    }
    int n = stb_vorbis_get_samples_float_interleaved(v, 2, chunk, CHUNK * 2);
    if (n > 0 && channels == 1)
      for (int i = 0; i < n; i++) chunk[i * 2 + 1] = chunk[i * 2]; /* mono: the same on both sides */
    if (n == 0) {
      if (loop && stb_vorbis_seek_start(v)) continue;
      stb_vorbis_close(v);
      v = NULL;
    }
    pthread_mutex_lock(&lock);
    if (gen == generation) {
      if (n == 0 && !v) playing = 0;
      for (int i = 0; i < n; i++) {
        uint32_t at = (ring_write + i) % RING_FRAMES;
        ring[at * 2] = chunk[i * 2];
        ring[at * 2 + 1] = chunk[i * 2 + 1];
      }
      ring_write += (uint32_t)n;
    }
    pthread_mutex_unlock(&lock);
  }
  return NULL;
}

int music_ogg_play(const char *path, int loop) {
  FILE *f = fopen(path, "rb"); /* a game file: opening it reads nothing */
  if (!f) return 0;
  if (!started) {
    if (pthread_create(&thread, NULL, decode, NULL) != 0) {
      fclose(f);
      return 0;
    }
    started = 1;
  }
  pthread_mutex_lock(&lock);
  if (pending) fclose(pending);
  pending = f;
  pending_loop = loop;
  generation++;
  ring_read = ring_write;
  source_rate = 0;
  playing = 1;
  pthread_mutex_unlock(&lock);
  phase = 0;
  paused = 0;
  return 1;
}

void music_ogg_stop(void) {
  pthread_mutex_lock(&lock);
  if (pending) fclose(pending);
  pending = NULL;
  generation++;
  ring_read = ring_write;
  playing = 0;
  pthread_mutex_unlock(&lock);
}

void music_ogg_pause(int pause) {
  paused = pause;
}

int music_ogg_playing(void) {
  pthread_mutex_lock(&lock);
  int p = playing;
  pthread_mutex_unlock(&lock);
  return p;
}

/* Adds up to `frames` frames of music at `rate` Hz to `out` (interleaved stereo), times `gain`. Plays nothing while the
 * track's start is still downloading, or when the decoder has fallen behind (it catches up from where it was). */
void music_ogg_mix(float *out, uint32_t frames, uint32_t rate, float gain) {
  if (paused || gain <= 0) return;
  pthread_mutex_lock(&lock);
  if (source_rate > 0) {
    double step = (double)source_rate / rate;
    for (uint32_t i = 0; i < frames; i++) {
      if (ring_write - ring_read < 2) break; /* underrun: silence until the decoder catches up */
      uint32_t a = ring_read % RING_FRAMES, b = (ring_read + 1) % RING_FRAMES;
      float t = (float)phase;
      out[i * 2] += gain * (ring[a * 2] + (ring[b * 2] - ring[a * 2]) * t);
      out[i * 2 + 1] += gain * (ring[a * 2 + 1] + (ring[b * 2 + 1] - ring[a * 2 + 1]) * t);
      phase += step;
      uint32_t whole = (uint32_t)phase;
      if (whole > ring_write - ring_read) { /* a source above twice the output rate, running short */
        whole = ring_write - ring_read;
        phase = whole;
      }
      ring_read += whole;
      phase -= whole;
    }
  }
  pthread_mutex_unlock(&lock);
}
