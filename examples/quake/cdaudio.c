/* CD music for the Quake example, from Ogg Vorbis files instead of a CD: track N is music/trackNN.ogg in the game
 * directory, as in later Quake ports. The engine asks for tracks as it did in 1996: a map's "sounds" field reaches the
 * client as svc_cdtrack, which calls CDAudio_Play, and the console has the cd command (cd play N, cd loop N, cd stop,
 * cd pause, cd resume, cd on, cd off, cd info). bgmvolume (the menu's CD Music Volume) sets the music's volume.
 *
 * This file replaces cd_null.c in the build (see build-wasm.js). The decoding is in music_ogg.c; platform.c's sound
 * driver mixes the music into the audio ring with the sound effects. MIT-licensed like the rest of rangeplay; the
 * program it is linked into is GPL-2.0, like the engine.
 */
#include <stdint.h>
#include <stdio.h>

#include "quakedef.h"
#include "music_ogg.h"

#define MUSIC_GAIN 0.6f /* the tracks are mastered loud next to the sound effects */

static qboolean enabled = true;
static int current; /* the track playing, or 0 */
static qboolean current_loops;

void CDAudio_Play(byte track, qboolean looping) {
  if (!enabled) return;
  /* a level restart asks again for the track it already plays */
  if (current == track && current_loops == looping && music_ogg_playing()) return;
  char path[MAX_OSPATH];
  snprintf(path, sizeof path, "%s/music/track%02d.ogg", com_gamedir, track);
  if (!music_ogg_play(path, looping)) {
    snprintf(path, sizeof path, "id1/music/track%02d.ogg", track); /* a mod without its own music plays the game's */
    if (!music_ogg_play(path, looping)) {
      /* no such track (track 0 is a map without music): silence, as when a CD player is asked for a track it lacks */
      if (track) Con_DPrintf("CDAudio: no music for track %d\n", track);
      CDAudio_Stop();
      return;
    }
  }
  current = track;
  current_loops = looping;
}

void CDAudio_Stop(void) {
  music_ogg_stop();
  current = 0;
}

void CDAudio_Pause(void) {
  music_ogg_pause(1);
}

void CDAudio_Resume(void) {
  music_ogg_pause(0);
}

void CDAudio_Update(void) {}

static void CD_f(void) {
  if (Cmd_Argc() < 2) return;
  char *command = Cmd_Argv(1);
  if (!Q_strcasecmp(command, "on")) {
    enabled = true;
  } else if (!Q_strcasecmp(command, "off")) {
    CDAudio_Stop();
    enabled = false;
  } else if (!Q_strcasecmp(command, "play") || !Q_strcasecmp(command, "loop")) {
    current = 0; /* play it from the start, even if it is the track playing */
    CDAudio_Play((byte)Q_atoi(Cmd_Argv(2)), !Q_strcasecmp(command, "loop"));
  } else if (!Q_strcasecmp(command, "stop")) {
    CDAudio_Stop();
  } else if (!Q_strcasecmp(command, "pause")) {
    CDAudio_Pause();
  } else if (!Q_strcasecmp(command, "resume")) {
    CDAudio_Resume();
  } else if (!Q_strcasecmp(command, "info")) {
    if (current && music_ogg_playing()) Con_Printf("%s track %d\n", current_loops ? "Looping" : "Playing", current);
    else Con_Printf("No track playing\n");
    Con_Printf("Volume is %g\n", bgmvolume.value);
  }
}

int CDAudio_Init(void) {
  Cmd_AddCommand("cd", CD_f);
  return 0;
}

void CDAudio_Shutdown(void) {
  CDAudio_Stop();
}

/* Called by platform.c's sound driver for each piece of the mix it sends to the audio ring. */
void CDAudio_Mix(float *out, uint32_t frames, uint32_t rate) {
  float volume = bgmvolume.value;
  if (volume > 1) volume = 1;
  music_ogg_mix(out, frames, rate, volume * MUSIC_GAIN);
}
