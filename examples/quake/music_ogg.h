/* music_ogg.c: Ogg Vorbis tracks decoded on their own thread, streamed through the game's file reads. MIT. */
#ifndef RP_QUAKE_MUSIC_OGG_H
#define RP_QUAKE_MUSIC_OGG_H
#include <stdint.h>

int music_ogg_play(const char *path, int loop); /* 0 when there is no such game file */
void music_ogg_stop(void);
void music_ogg_pause(int pause);
int music_ogg_playing(void);
void music_ogg_mix(float *out, uint32_t frames, uint32_t rate, float gain); /* adds to interleaved stereo */

#endif
