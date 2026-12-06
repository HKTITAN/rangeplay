// The engine's source files, shared by build-wasm.js and headless/run.js: quakegeneric's meson.build, minus sys_null,
// vid_null, snd_null and its main loop (platform.c, or headless.c, replaces them) and cd_null (cdaudio.c replaces it).
export const SOURCES = `chase cl_demo cl_input cl_main cl_parse cl_tent cmd common console crc cvar d_edge d_fill d_init
  d_modech d_part d_polyse d_scan d_sky d_sprite d_surf d_vars d_zpoint draw host_cmd host in_null keys mathlib menu
  model net_loop net_main net_none net_vcr nonintel pr_cmds pr_edict pr_exec r_aclip r_alias r_bsp r_draw r_edge
  r_efrag r_light r_main r_misc r_part r_sky r_sprite r_surf r_vars sbar screen sv_main sv_move sv_phys sv_user view
  wad world zone`.split(/\s+/);
