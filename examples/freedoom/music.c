/* Music for the Freedoom example: a MIDI and MUS player that plays on an emulated OPL3 chip, with the instrument bank in
 * the game's own GENMIDI lump. That is how Doom played music on the sound cards of 1993, and Freedoom ships a GENMIDI
 * bank made for it, so no instrument data comes from anywhere but the WAD.
 *
 * The chip is Nuked OPL3 (LGPL-2.1-or-later, fetched by build-wasm.js). This file is the sequencer and the driver: it
 * reads a song (Standard MIDI File, format 0 or 1, or Doom's MUS) into one list of timed events, allocates the chip's 18
 * two-operator voices to notes, and renders 48 kHz stereo that platform.c adds to the sound-effects mix. Everything runs
 * on the game thread, inside the mixer: the song advances only as fast as audio is taken from the ring, so it stays
 * in step with the sound effects and waits, like them, until the page starts audio.
 *
 * MIT-licensed like the rest of rangeplay; the program it is linked into is GPL-2.0, like the engine.
 */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "opl3.h"
#include "music.h"

/* ---- the GENMIDI lump: "#OPL_II#", then 175 instruments of 36 bytes (128 melodic, then percussion keys 35-81) ---- */

#define GM_HEADER 8
#define GM_INSTRUMENTS 175
#define GM_INSTRUMENT_BYTES 36
#define GM_FIXED_PITCH 0x0001
#define GM_DOUBLE_VOICE 0x0004

typedef struct {
  uint8_t mod[6], feedback, car[6]; /* per operator: tremolo, attack, sustain, waveform, scale (KSL), level */
  int16_t base_note;                /* added to the note played */
} gm_voice_t;

typedef struct {
  uint16_t flags;
  uint8_t fine_tuning; /* detune of the second voice */
  uint8_t fixed_note;
  gm_voice_t voice[2];
} gm_instrument_t;

static gm_instrument_t bank[GM_INSTRUMENTS];
static int have_bank;

/* ---- songs: one list of events, in seconds from the start ---- */

enum { EV_END = 0x00, EV_NOTE_OFF = 0x80, EV_NOTE_ON = 0x90, EV_CONTROL = 0xb0, EV_PROGRAM = 0xc0, EV_BEND = 0xe0, EV_TEMPO = 0xff };

typedef struct {
  double time;
  uint8_t type, channel, a, b;
} event_t;

typedef struct {
  event_t *events;
  uint32_t count;
  double length;
} song_t;

/* the list is built in MIDI ticks, then timed with the song's tempo map */
typedef struct {
  event_t *e;
  uint32_t n, cap;
  int failed;
} builder_t;

static void add(builder_t *b, double tick, uint8_t type, uint8_t channel, uint8_t a, uint8_t bb) {
  if (b->failed) return;
  if (b->n == b->cap) {
    uint32_t cap = b->cap ? b->cap * 2 : 1024;
    event_t *e = realloc(b->e, cap * sizeof *e);
    if (!e) {
      b->failed = 1;
      return;
    }
    b->e = e;
    b->cap = cap;
  }
  b->e[b->n++] = (event_t){tick, type, channel, a, bb};
}

static uint32_t varlen(const uint8_t **p, const uint8_t *end) {
  uint32_t v = 0;
  for (int i = 0; i < 4 && *p < end; i++) {
    uint8_t c = *(*p)++;
    v = (v << 7) | (c & 0x7f);
    if (!(c & 0x80)) break;
  }
  return v;
}

static uint32_t be32(const uint8_t *p) {
  return (uint32_t)p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3];
}

/* A Standard MIDI File: every track's channel events and tempo changes, in ticks. Returns ticks per quarter note, or 0. */
static int read_midi(builder_t *b, const uint8_t *data, uint32_t len, double *seconds_per_tick) {
  if (len < 14 || memcmp(data, "MThd", 4) || be32(data + 4) < 6) return 0;
  int format = data[8] << 8 | data[9], tracks = data[10] << 8 | data[11];
  int16_t division = (int16_t)(data[12] << 8 | data[13]);
  if (format > 1 || division == 0 || be32(data + 4) > len - 8) return 0;
  *seconds_per_tick = 0;
  if (division < 0) { /* SMPTE: frames a second times ticks a frame, a fixed time per tick */
    int fps = -(division >> 8), per_frame = division & 0xff;
    if (fps <= 0 || per_frame == 0) return 0;
    *seconds_per_tick = 1.0 / (fps * per_frame);
  }
  const uint8_t *p = data + 8 + be32(data + 4), *end = data + len;
  for (int t = 0; t < tracks && p + 8 <= end; t++) {
    if (memcmp(p, "MTrk", 4)) return 0;
    uint32_t tl = be32(p + 4);
    const uint8_t *q = p + 8, *qe = tl > (uint32_t)(end - q) ? end : q + tl; /* no pointer overflow on wasm32 */
    p = qe;
    double tick = 0;
    uint8_t status = 0;
    while (q < qe) {
      tick += varlen(&q, qe);
      if (q >= qe) break;
      if (*q & 0x80) status = *q++;
      if (status == 0xff) { /* meta event: only the tempo matters */
        if (q + 1 > qe) break;
        uint8_t type = *q++;
        uint32_t n = varlen(&q, qe);
        /* tempo in microseconds per quarter note: 24 bits, kept in channel, a and b */
        if (type == 0x51 && n == 3 && q + 3 <= qe) add(b, tick, EV_TEMPO, q[0], q[1], q[2]);
        if (type == 0x2f) { /* end of track: the song lasts until here, silence included */
          add(b, tick, EV_END, 0, 0, 0);
          break;
        }
        q += n;
        status = 0;
      } else if (status == 0xf0 || status == 0xf7) { /* system exclusive: skipped */
        q += varlen(&q, qe);
        status = 0;
      } else if (status >= 0x80) {
        uint8_t type = status & 0xf0, ch = status & 0x0f;
        uint8_t a = q < qe ? *q++ & 0x7f : 0, d = 0;
        if (type != 0xc0 && type != 0xd0) d = q < qe ? *q++ & 0x7f : 0;
        if (type == 0x90 && d == 0) type = EV_NOTE_OFF;
        if (type == EV_NOTE_OFF || type == EV_NOTE_ON || type == EV_CONTROL || type == EV_PROGRAM || type == EV_BEND)
          add(b, tick, type, ch, a, d);
      } else {
        break; /* data byte with no running status: the track is damaged */
      }
    }
  }
  return division > 0 ? division : 1;
}

/* Doom's MUS format: 140 ticks a second; channel 15 is percussion (MIDI channel 9). */
static int read_mus(builder_t *b, const uint8_t *data, uint32_t len) {
  static const uint8_t controllers[] = {0, 0, 1, 7, 10, 11, 91, 93, 64, 67}; /* MUS controller 1-9 to MIDI */
  static const uint8_t system[] = {120, 123, 126, 127, 121};                   /* MUS system events 10-14 */
  if (len < 16 || memcmp(data, "MUS\x1a", 4)) return 0;
  uint32_t start = data[6] | data[7] << 8;
  const uint8_t *p = data + start, *end = data + len;
  uint8_t velocity[16];
  memset(velocity, 100, sizeof velocity);
  double tick = 0;
  while (p < end) {
    uint8_t d = *p++, type = (d >> 4) & 7, mus_ch = d & 15;
    uint8_t ch = mus_ch == 15 ? 9 : mus_ch >= 9 ? mus_ch + 1 : mus_ch;
    uint8_t x = 0, y = 0;
    switch (type) {
      case 0: /* release note */
        x = p < end ? *p++ & 0x7f : 0;
        add(b, tick, EV_NOTE_OFF, ch, x, 0);
        break;
      case 1: /* play note, with a new volume if the top bit is set */
        x = p < end ? *p++ : 0;
        if (x & 0x80) velocity[ch] = p < end ? *p++ & 0x7f : 0;
        add(b, tick, EV_NOTE_ON, ch, x & 0x7f, velocity[ch]);
        break;
      case 2: /* pitch wheel: 0-255, 128 centred */
        x = p < end ? *p++ : 128;
        add(b, tick, EV_BEND, ch, (x << 6) & 0x7f, x >> 1);
        break;
      case 3: /* system event */
        x = p < end ? *p++ & 0x7f : 0;
        if (x >= 10 && x <= 14) add(b, tick, EV_CONTROL, ch, system[x - 10], 0);
        break;
      case 4: /* controller */
        x = p < end ? *p++ & 0x7f : 0;
        y = p < end ? *p++ & 0x7f : 0;
        if (x == 0) add(b, tick, EV_PROGRAM, ch, y, 0);
        else if (x < 10) add(b, tick, EV_CONTROL, ch, controllers[x], y);
        break;
      case 5: break; /* end of measure */
      case 6: /* score end */
        add(b, tick, EV_END, 0, 0, 0);
        return 140;
      case 7: p++; break;
    }
    if (d & 0x80) tick += varlen(&p, end);
  }
  return 140;
}

/* by tick, then by position in the file: a format-1 file's tracks merge in order */
struct keyed {
  double tick;
  uint32_t index;
};

static int by_tick(const void *x, const void *y) {
  const struct keyed *a = x, *b = y;
  if (a->tick != b->tick) return a->tick < b->tick ? -1 : 1;
  return a->index < b->index ? -1 : a->index > b->index;
}

void *music_load(const void *data, int len) {
  builder_t b = {0};
  double fixed = 0; /* seconds per tick, for MUS and SMPTE-timed MIDI */
  int division = read_midi(&b, data, (uint32_t)len, &fixed);
  if (!division) {
    free(b.e);
    b = (builder_t){0};
    division = read_mus(&b, data, (uint32_t)len);
    fixed = 1.0 / 140;
  }
  if (!division || b.failed || !b.n) {
    free(b.e);
    return NULL;
  }
  /* order by tick, keeping file order for events at the same tick */
  struct keyed *order = malloc(b.n * sizeof *order);
  event_t *sorted = malloc(b.n * sizeof *sorted);
  song_t *s = malloc(sizeof *s);
  if (!order || !sorted || !s) {
    free(order), free(sorted), free(s), free(b.e);
    return NULL;
  }
  for (uint32_t i = 0; i < b.n; i++) order[i] = (struct keyed){b.e[i].time, i};
  qsort(order, b.n, sizeof *order, by_tick);
  /* ticks to seconds, following tempo changes (500,000 microseconds a quarter note until the first one) */
  double spt = fixed ? fixed : 0.5 / division, last_tick = 0, now = 0;
  uint32_t n = 0;
  for (uint32_t i = 0; i < b.n; i++) {
    event_t e = b.e[order[i].index];
    now += (e.time - last_tick) * spt;
    last_tick = e.time;
    if (e.type == EV_TEMPO) {
      uint32_t us = (uint32_t)e.channel << 16 | e.a << 8 | e.b;
      if (!fixed && us) spt = us / 1e6 / division;
      continue;
    }
    e.time = now;
    sorted[n++] = e;
  }
  free(order);
  free(b.e);
  s->events = sorted;
  s->count = n;
  s->length = now;
  return s;
}

void music_free(void *handle) {
  song_t *s = handle;
  if (!s) return;
  free(s->events);
  free(s);
}

/* ---- the chip and its voices ---- */

#define VOICES 18 /* OPL3: two banks of nine two-operator channels */
#define BLOCK 64  /* frames rendered between event checks: 1.3 ms */

static opl3_chip chip;
static uint32_t out_rate;

static struct {
  int on;          /* key held */
  int channel, note, sustained;
  const gm_instrument_t *instrument;
  const gm_voice_t *v;
  int second;      /* the second voice of a double-voice instrument */
  uint32_t age;    /* when it started, for stealing the oldest */
  uint64_t released; /* frame it was keyed off at */
} voices[VOICES];
static uint32_t clock_count;
static uint64_t rendered; /* frames the chip has generated */

static struct {
  uint8_t program, volume, expression, pan, sustain;
  int bend;  /* -8192..8191 */
} channels[16];

static const song_t *song;
static uint32_t next_event;
static double position; /* seconds */
static int looping, paused, tail; /* tail: frames still to render after the song stops, for the notes' release */
static float master = 1.0f;

static void reg(int r, int v) {
  OPL3_WriteReg(&chip, (uint16_t)r, (uint8_t)v);
}

static const uint8_t op_offset[9] = {0x00, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x10, 0x11, 0x12};

static int bank_of(int voice) {
  return voice < 9 ? 0 : 0x100;
}

static int modulator(int voice) {
  return bank_of(voice) | op_offset[voice % 9];
}

/* attenuation in the chip's 0.75 dB steps for a MIDI loudness of 0..1, following the General MIDI curve (40 log10) */
static int attenuation(double x) {
  if (x <= 0.0001) return 63;
  int steps = (int)lrint(-40.0 * log10(x) / 0.75);
  return steps > 63 ? 63 : steps < 0 ? 0 : steps;
}

static void set_level(int i) {
  const gm_voice_t *v = voices[i].v;
  int c = voices[i].channel;
  double loud = (voices[i].note >> 8) / 127.0 * channels[c].volume / 127.0 * channels[c].expression / 127.0;
  int att = attenuation(loud);
  int car = (v->car[5] & 0x3f) + att, mod = v->mod[5] & 0x3f;
  if (v->feedback & 1) mod += att; /* additive: both operators are heard */
  reg(0x40 + modulator(i) + 3, (v->car[4] & 0xc0) | (car > 63 ? 63 : car));
  reg(0x40 + modulator(i), (v->mod[4] & 0xc0) | (mod > 63 ? 63 : mod));
}

static void set_pan(int i) {
  int pan = channels[voices[i].channel].pan, out = pan < 32 ? 0x10 : pan > 96 ? 0x20 : 0x30; /* left, right or both */
  reg(0xc0 + bank_of(i) + i % 9, voices[i].v->feedback | out);
}

static void set_frequency(int i, int key_on) {
  const gm_instrument_t *in = voices[i].instrument;
  int note = voices[i].note & 0xff;
  /* a fixed-pitch instrument (most drums) plays its own note, without the voice's note offset */
  int offset = voices[i].v->base_note;
  if (in->flags & GM_FIXED_PITCH) note = in->fixed_note, offset = 0;
  /* DMX, the sound library Doom shipped with, plays an octave above the MIDI note; GENMIDI banks are tuned for that */
  double pitch = note + 12 + offset + channels[voices[i].channel].bend / 4096.0; /* bend: 2 semitones */
  if (voices[i].second) pitch += ((in->fine_tuning / 2) - 64) / 32.0;
  double hz = 440.0 * pow(2.0, (pitch - 69) / 12.0);
  int block = 0, fnum = 0;
  for (; block < 8; block++) {
    fnum = (int)lrint(hz * (double)(1 << (20 - block)) / 49716.0);
    if (fnum < 1024) break;
  }
  if (block > 7) block = 7, fnum = 1023;
  int b = bank_of(i), ch = i % 9;
  reg(0xa0 + b + ch, fnum & 0xff);
  reg(0xb0 + b + ch, (key_on ? 0x20 : 0) | block << 2 | (fnum >> 8 & 3));
}

static void key_off(int i) {
  voices[i].on = 0;
  voices[i].sustained = 0;
  voices[i].released = rendered;
  if (voices[i].instrument) set_frequency(i, 0);
}

/* The free voice released longest ago, so a note does not land on one still ringing; if every voice is busy, the oldest
 * note's. The chip restarts a note's envelope only from a voice it has seen keyed off, so a voice keyed off since the
 * last frame it generated gets one frame to see it (a 21-microsecond gap, which nobody hears). */
static int free_voice(void) {
  int best = -1, oldest = 0;
  for (int i = 0; i < VOICES; i++) {
    if (!voices[i].on && (best < 0 || voices[i].released < voices[best].released)) best = i;
    if (voices[i].age < voices[oldest].age) oldest = i;
  }
  if (best < 0) key_off(best = oldest);
  if (voices[best].released == rendered && rendered) {
    int16_t frame[2];
    OPL3_GenerateResampled(&chip, frame);
  }
  return best;
}

static void note_on(int c, int note, int velocity) {
  const gm_instrument_t *in;
  if (c == 9) {
    if (note < 35 || note > 81) return;
    in = &bank[128 + note - 35];
  } else {
    in = &bank[channels[c].program];
  }
  for (int k = 0; k < ((in->flags & GM_DOUBLE_VOICE) ? 2 : 1); k++) {
    int i = free_voice();
    const gm_voice_t *v = &in->voice[k];
    int m = modulator(i);
    voices[i] = (typeof(voices[i])){1, c, note | velocity << 8, 0, in, v, k, ++clock_count, 0};
    reg(0x20 + m, v->mod[0]), reg(0x60 + m, v->mod[1]), reg(0x80 + m, v->mod[2]), reg(0xe0 + m, v->mod[3]);
    reg(0x20 + m + 3, v->car[0]), reg(0x60 + m + 3, v->car[1]), reg(0x80 + m + 3, v->car[2]), reg(0xe0 + m + 3, v->car[3]);
    set_level(i);
    set_pan(i);
    set_frequency(i, 1);
  }
}

static void note_off(int c, int note) {
  for (int i = 0; i < VOICES; i++) {
    if (!voices[i].on || voices[i].channel != c || (voices[i].note & 0xff) != note) continue;
    if (channels[c].sustain) voices[i].sustained = 1;
    else key_off(i);
  }
}

static void all_notes_off(int c) {
  for (int i = 0; i < VOICES; i++)
    if (voices[i].on && (c < 0 || voices[i].channel == c)) key_off(i);
}

static void reset_channels(void) {
  for (int c = 0; c < 16; c++) channels[c] = (typeof(channels[c])){0, 100, 127, 64, 0, 0};
}

static void control(int c, int number, int value) {
  switch (number) {
    case 7: channels[c].volume = value; break;
    case 11: channels[c].expression = value; break;
    case 10: channels[c].pan = value; break;
    case 64:
      channels[c].sustain = value >= 64;
      if (!channels[c].sustain)
        for (int i = 0; i < VOICES; i++)
          if (voices[i].on && voices[i].channel == c && voices[i].sustained) key_off(i);
      return;
    case 120: case 123: all_notes_off(c); return;
    case 121:
      channels[c].expression = 127, channels[c].sustain = 0, channels[c].bend = 0;
      break;
    default: return;
  }
  for (int i = 0; i < VOICES; i++) {
    if (!voices[i].on || voices[i].channel != c) continue;
    if (number == 10) set_pan(i);
    else if (number == 121) set_frequency(i, 1), set_level(i);
    else set_level(i);
  }
}

static void dispatch(const event_t *e) {
  int c = e->channel & 15;
  switch (e->type) {
    case EV_NOTE_ON: note_on(c, e->a, e->b); break;
    case EV_NOTE_OFF: note_off(c, e->a); break;
    case EV_CONTROL: control(c, e->a, e->b); break;
    case EV_PROGRAM: channels[c].program = e->a & 0x7f; break;
    case EV_BEND:
      channels[c].bend = (e->a | e->b << 7) - 8192;
      for (int i = 0; i < VOICES; i++)
        if (voices[i].on && voices[i].channel == c) set_frequency(i, 1);
      break;
  }
}

/* ---- the interface platform.c uses ---- */

int music_init(const void *genmidi, int len, uint32_t rate) {
  const uint8_t *p = genmidi;
  if (!p || len < GM_HEADER + GM_INSTRUMENTS * GM_INSTRUMENT_BYTES || memcmp(p, "#OPL_II#", 8)) return 0;
  for (int i = 0; i < GM_INSTRUMENTS; i++) {
    const uint8_t *q = p + GM_HEADER + i * GM_INSTRUMENT_BYTES;
    gm_instrument_t *in = &bank[i];
    in->flags = q[0] | q[1] << 8;
    in->fine_tuning = q[2];
    in->fixed_note = q[3];
    for (int k = 0; k < 2; k++) {
      const uint8_t *v = q + 4 + k * 16;
      memcpy(in->voice[k].mod, v, 6);
      in->voice[k].feedback = v[6];
      memcpy(in->voice[k].car, v + 7, 6);
      in->voice[k].base_note = (int16_t)(v[14] | v[15] << 8);
    }
  }
  out_rate = rate;
  OPL3_Reset(&chip, rate);
  reg(0x105, 0x01); /* OPL3 mode: 18 voices and stereo */
  reg(0x104, 0x00); /* no four-operator voices */
  reg(0x01, 0x20);  /* waveform select */
  reg(0xbd, 0x00);  /* melodic mode, no rhythm section */
  reset_channels();
  have_bank = 1;
  return 1;
}

void music_play(void *handle, int loop) {
  if (!have_bank) return;
  all_notes_off(-1);
  reset_channels();
  song = handle;
  next_event = 0;
  position = 0;
  looping = loop;
  paused = 0;
}

void music_stop(void) {
  if (!song) return;
  all_notes_off(-1);
  song = NULL;
  tail = (int)out_rate; /* let the released notes ring out for a second */
}

int music_playing(void) {
  return song != NULL;
}

void music_pause(int pause) {
  paused = pause;
}

void music_volume(int volume) {
  master = volume < 0 ? 0 : volume > 127 ? 1 : volume / 127.0f;
}

/* Adds `frames` frames of the song to `out` (interleaved stereo floats). */
void music_render(float *out, uint32_t frames) {
  static int16_t block[BLOCK * 2];
  if (!have_bank || paused || (!song && tail <= 0)) return;
  const float gain = master * 1.6f / 32768.0f; /* the chip is quiet next to the sound effects at full scale */
  while (frames) {
    if (song) {
      while (next_event < song->count && song->events[next_event].time <= position) dispatch(&song->events[next_event++]);
      if (next_event == song->count) {
        if (looping) {
          all_notes_off(-1);
          reset_channels();
          next_event = 0;
          position = 0;
        } else {
          music_stop();
        }
      }
    }
    uint32_t n = frames < BLOCK ? frames : BLOCK;
    OPL3_GenerateStream(&chip, block, n);
    /* the chip's output has a DC offset: a one-pole high-pass at about 10 Hz takes it out */
    static float last_in[2], last_out[2];
    for (uint32_t i = 0; i < n * 2; i++) {
      float x = block[i] * gain, y = x - last_in[i & 1] + 0.9987f * last_out[i & 1];
      last_in[i & 1] = x;
      last_out[i & 1] = y;
      out[i] += y;
    }
    out += n * 2;
    frames -= n;
    position += (double)n / out_rate;
    rendered += n;
    if (!song) tail -= (int)n;
  }
}
