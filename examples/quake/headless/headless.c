/* A headless Quake for checking LibreQuake against the engine: the same patched engine as the demo, with this file in
 * place of platform.c. It reads the game's files straight from disk (Emscripten's NODERAWFS), renders into memory,
 * plays no sound, and takes no input. run.js builds it and runs it under Node.
 *
 *   quake-headless [engine args] -check map <name>...    load each map and run it for a few seconds of game time
 *   quake-headless [engine args] -check demo <name>...   play each demo through to its end (as a timedemo)
 *
 * Each check prints one line, "CHECK <kind> <name> ok <details>" or "CHECK <kind> <name> FAIL <why>"; run.js reads
 * them. A Sys_Error aborts the program, which run.js also counts as a failure. With the example's music (cdaudio.c),
 * a map check also reports the CD track the map asked for and how loud its first two seconds decode.
 *
 * MIT-licensed like the rest of rangeplay; the program it is linked into is GPL-2.0, like the engine.
 */
#include <errno.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "quakedef.h"
#include "d_local.h"
#include "quakegeneric.h"

#define HUNK_BYTES (96 << 20)

/* from emscripten.h, which cannot be included here: its <stdbool.h> breaks Quake's own true and false */
void emscripten_force_exit(int status);

/* ---- files: from disk ---- */

#define MAX_HANDLES 32
static FILE *handles[MAX_HANDLES];

int Sys_FileOpenRead(char *path, int *hndl) {
  for (int h = 1; h < MAX_HANDLES; h++) {
    if (handles[h]) continue;
    FILE *f = fopen(path, "rb");
    if (!f) break;
    handles[h] = f;
    *hndl = h;
    fseek(f, 0, SEEK_END);
    int len = (int)ftell(f);
    fseek(f, 0, SEEK_SET);
    return len;
  }
  *hndl = -1;
  return -1;
}

int Sys_FileOpenWrite(char *path) {
  for (int h = 1; h < MAX_HANDLES; h++) {
    if (handles[h]) continue;
    handles[h] = fopen(path, "wb");
    if (!handles[h]) Sys_Error("Error opening %s: %s", path, strerror(errno));
    return h;
  }
  Sys_Error("out of file handles");
  return -1;
}

void Sys_FileClose(int h) {
  fclose(handles[h]);
  handles[h] = NULL;
}

void Sys_FileSeek(int h, int position) {
  fseek(handles[h], position, SEEK_SET);
}

int Sys_FileRead(int h, void *dest, int count) {
  return (int)fread(dest, 1, count, handles[h]);
}

int Sys_FileWrite(int h, void *data, int count) {
  return (int)fwrite(data, 1, count, handles[h]);
}

int Sys_FileTime(char *path) {
  struct stat st;
  return stat(path, &st) == 0 ? 1 : -1;
}

void Sys_mkdir(char *path) {
  mkdir(path, 0777);
}

/* ---- video: into memory ---- */

viddef_t vid;
static int vid_w = 320, vid_h = 240;
static byte *vid_buffer, *surfcache;
static short *zbuffer;
static unsigned char palette[768];

void VID_SetPalette(unsigned char *p) {
  memcpy(palette, p, sizeof palette);
}

void VID_ShiftPalette(unsigned char *p) {
  VID_SetPalette(p);
}

void VID_Init(unsigned char *p) {
  vid.width = vid.conwidth = vid_w;
  vid.height = vid.conheight = vid_h;
  vid.maxwarpwidth = WARP_WIDTH;
  vid.maxwarpheight = WARP_HEIGHT;
  vid.aspect = ((float)vid_h / vid_w) * (320.0f / 240.0f);
  vid.numpages = 1;
  vid.colormap = host_colormap;
  vid.fullbright = 256 - LittleLong(*((int *)vid.colormap + 2048));
  vid_buffer = malloc(vid_w * vid_h);
  zbuffer = malloc(vid_w * vid_h * sizeof *zbuffer);
  vid.buffer = vid.conbuffer = vid_buffer;
  vid.rowbytes = vid.conrowbytes = vid_w;
  d_pzbuffer = zbuffer;
  int size = D_SurfaceCacheForRes(vid_w, vid_h);
  surfcache = malloc(size);
  if (!vid_buffer || !zbuffer || !surfcache) Sys_Error("out of memory for the screen");
  D_InitCaches(surfcache, size);
  VID_SetPalette(p);
}

void VID_Shutdown(void) {}
void VID_Update(vrect_t *rects) { (void)rects; }
void D_BeginDirectRect(int x, int y, byte *pbitmap, int width, int height) { (void)x, (void)y, (void)pbitmap, (void)width, (void)height; }
void D_EndDirectRect(int x, int y, int width, int height) { (void)x, (void)y, (void)width, (void)height; }

/* the last frame as a PPM image, to look at when a check fails */
static void screenshot(const char *path) {
  FILE *f = fopen(path, "wb");
  if (!f) return;
  fprintf(f, "P6\n%d %d\n255\n", vid_w, vid_h);
  for (int i = 0; i < vid_w * vid_h; i++) fwrite(palette + vid_buffer[i] * 3, 1, 3, f);
  fclose(f);
}

/* ---- no input ---- */

int QG_GetKey(int *down, int *key) { (void)down, (void)key; return 0; }
void QG_GetMouseMove(int *x, int *y) { *x = *y = 0; }
void QG_GetJoyAxes(float *axes) { (void)axes; }

/* ---- the rest of the system interface ---- */

qboolean isDedicated;

void Sys_Error(char *error, ...) {
  char text[1024];
  va_list ap;
  va_start(ap, error);
  vsnprintf(text, sizeof text, error, ap);
  va_end(ap);
  printf("Sys_Error: %s\n", text);
  fflush(stdout);
  exit(2);
}

void Sys_Printf(char *fmt, ...) {
  char text[2048];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(text, sizeof text, fmt, ap);
  va_end(ap);
  for (unsigned char *c = (unsigned char *)text; *c; c++) {
    *c &= 0x7f;
    if (*c < 32 && *c != '\n' && *c != '\t') *c = ' ';
  }
  fputs(text, stdout);
}

void Sys_DebugLog(char *file, char *fmt, ...) { (void)file, (void)fmt; }

void Sys_Quit(void) {
  exit(0);
}

/* game time: a tenth of a second per frame, however long the frame took to compute */
static double now = 1.0;

double Sys_FloatTime(void) {
  return now;
}

char *Sys_ConsoleInput(void) { return NULL; }
void Sys_Sleep(void) {}
void Sys_SendKeyEvents(void) {}
void Sys_MakeCodeWriteable(unsigned long startaddr, unsigned long length) { (void)startaddr, (void)length; }
void Sys_HighFPPrecision(void) {}
void Sys_LowFPPrecision(void) {}

static void frame(void) {
  now += 0.1;
  Host_Frame(0.1f);
}

/* ---- the checks ---- */

#ifdef HEADLESS_MUSIC
#include "music_ogg.h"
void CDAudio_Mix(float *out, uint32_t frames, uint32_t rate);

/* Waits (in real time) for the map's track to start decoding, then mixes two seconds of it and reports its level.
 * Returns 0 when the map asks for a track that is missing, or that is there but does not play. */
static int report_music(char *details, size_t size) {
  static float buf[4096 * 2];
  char path[MAX_OSPATH];
  struct stat st;
  snprintf(path, sizeof path, "%s/music/track%02d.ogg", com_gamedir, cl.cdtrack);
  if (stat(path, &st) != 0) snprintf(path, sizeof path, "id1/music/track%02d.ogg", cl.cdtrack); /* as CDAudio_Play */
  if (cl.cdtrack > 0 && stat(path, &st) != 0) { /* the map has music, and the game should have shipped it */
    snprintf(details, size, " music: track %d is missing (%s)", cl.cdtrack, path);
    return 0;
  }
  if (!music_ogg_playing()) {
    snprintf(details, size, cl.cdtrack > 0 ? " music: track %d did not play" : " music: none (track %d)", cl.cdtrack);
    return cl.cdtrack == 0;
  }
  double sum = 0;
  uint32_t got = 0;
  for (int tries = 0; tries < 500 && got < 44100 * 2; tries++) {
    uint32_t n = 4096;
    memset(buf, 0, n * 2 * sizeof(float));
    CDAudio_Mix(buf, n, 44100);
    uint32_t frames = 0; /* frames with sound: the mixer leaves the rest silent when the decoder is behind */
    for (uint32_t i = 0; i < n; i++) {
      sum += (double)buf[i * 2] * buf[i * 2] + (double)buf[i * 2 + 1] * buf[i * 2 + 1];
      frames += buf[i * 2] != 0 || buf[i * 2 + 1] != 0;
    }
    got += frames;
    if (!frames) usleep(10000); /* still opening the file, or the decoder is behind */
  }
  snprintf(details, size, " music: track %d, %.1f s decoded, rms %.3f", cl.cdtrack, got / 44100.0,
           got ? sqrt(sum / (got * 2.0)) : 0.0);
  return got >= 44100 * 2;
}
#endif

static int check_map(const char *name) {
  char details[160] = "";
  Cbuf_AddText(va("map %s\n", name));
  int frames = 0;
  while (frames < 600 && !(sv.active && !strcmp(sv.name, name) && cls.signon == SIGNONS)) frame(), frames++;
  if (!(sv.active && !strcmp(sv.name, name) && cls.signon == SIGNONS)) {
    printf("CHECK map %s FAIL not running after %d frames\n", name, frames);
    return 0;
  }
  for (int i = 0; i < 50; i++) frame(); /* five seconds of play: monsters wake, triggers fire */
  if (!sv.active || strcmp(sv.name, name)) {
    printf("CHECK map %s FAIL the server stopped\n", name);
    return 0;
  }
  int ok = 1;
#ifdef HEADLESS_MUSIC
  ok = report_music(details, sizeof details);
#endif
  printf("CHECK map %s %s %d entities%s\n", name, ok ? "ok" : "FAIL", sv.num_edicts, details);
  return ok;
}

static int check_demo(const char *name) {
  Cbuf_AddText(va("timedemo %s\n", name));
  frame();
  if (!cls.demoplayback) {
    printf("CHECK demo %s FAIL did not start\n", name);
    return 0;
  }
  int frames = 1;
  while (cls.demoplayback && frames < 200000) frame(), frames++;
  if (cls.demoplayback) {
    printf("CHECK demo %s FAIL still playing after %d frames\n", name, frames);
    return 0;
  }
  printf("CHECK demo %s ok %d frames\n", name, frames);
  return 1;
}

/* the engine settings platform.c uses */
static char *defaults[] = {"-zone", "1024", "+r_maxedges", "60000", "+r_maxsurfs", "20000"};
#define NDEFAULTS (int)(sizeof defaults / sizeof defaults[0])

int main(int argc, char **argv) {
  static quakeparms_t parms;
  static char *args[MAX_NUM_ARGVS];
  int n = 0, check = 0;
  args[n++] = argv[0];
  for (int i = 0; i < NDEFAULTS; i++) args[n++] = defaults[i];
  for (int i = 1; i < argc && n < MAX_NUM_ARGVS; i++) {
    if (!strcmp(argv[i], "-check")) {
      check = i + 1;
      break;
    }
    args[n++] = argv[i];
  }
  if (!check || check >= argc) {
    printf("usage: quake-headless [engine args] -check map|demo <name>...\n");
    return 1;
  }
  parms.memsize = HUNK_BYTES;
  parms.membase = malloc(parms.memsize);
  parms.basedir = ".";
  COM_InitArgv(n, args);
  parms.argc = com_argc;
  parms.argv = com_argv;
  Host_Init(&parms);
#ifdef HEADLESS_MUSIC
  /* the music's volume: id's sound code registers it, and this build has none (snd_null.c) */
  if (!Cvar_FindVar("bgmvolume")) Cvar_RegisterVariable(&bgmvolume);
#endif

  /* quake.rc starts the demo loop: stop it */
  for (int i = 0; i < 5; i++) frame();
  cls.demonum = -1;
  Cbuf_AddText("disconnect\n");
  frame();

  int failed = 0;
  for (int i = check + 1; i < argc; i++) {
    int ok = !strcmp(argv[check], "map") ? check_map(argv[i]) : check_demo(argv[i]);
    if (!ok) {
      screenshot(va("../.build/headless/%s.ppm", argv[i])); /* the run starts in .assets */
      failed++;
    }
    fflush(stdout);
  }
  printf("CHECKS %d failed\n", failed);
  fflush(stdout);
  emscripten_force_exit(failed ? 1 : 0); /* exit() would wait for the music thread, which never ends */
}
