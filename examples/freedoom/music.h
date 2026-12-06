/* music.c: MIDI and MUS songs played on an emulated OPL3 with the WAD's GENMIDI instruments. MIT. */
#ifndef RP_DOOM_MUSIC_H
#define RP_DOOM_MUSIC_H
#include <stdint.h>

int music_init(const void *genmidi, int len, uint32_t rate); /* 0 when the lump is not a GENMIDI bank */
void *music_load(const void *data, int len);                 /* a MIDI or MUS song, or NULL */
void music_free(void *song);
void music_play(void *song, int loop);
void music_stop(void);
int music_playing(void);
void music_pause(int pause);
void music_volume(int volume); /* 0..127 */
void music_render(float *out, uint32_t frames); /* adds to interleaved stereo */

#endif
