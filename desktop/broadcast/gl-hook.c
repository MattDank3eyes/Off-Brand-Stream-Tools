/* OpenGL and EGL swap-buffer hook. LD_PRELOAD this into a Wine/OpenGL game.
   Frames are BGRA, top-down, on the socket in OB_GAME_HOOK (default /tmp/ob-game-hook.sock).
   Vulkan/DXVK games are not captured here; the app falls back to the window portal, then a screen crop.
   The socket is non-blocking. A slow reader drops the frame instead of stalling the game. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <fcntl.h>

#define GL_VIEWPORT 0x0BA2
#define GL_RGBA 0x1908
#define GL_UNSIGNED_BYTE 0x1401

static int sock = -1;
static int gave_up = 0;
static unsigned long long last_ms = 0;

static void (*real_glGetIntegerv)(unsigned int, int *) = NULL;
static void (*real_glReadPixels)(int, int, int, int, unsigned int, unsigned int, void *) = NULL;

static unsigned long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (unsigned long long)ts.tv_sec * 1000ull + (unsigned long long)ts.tv_nsec / 1000000ull;
}

static void connect_once(void) {
  const char *path;
  struct sockaddr_un addr;
  int fd;
  if (sock >= 0 || gave_up) return;
  path = getenv("OB_GAME_HOOK");
  if (!path || !path[0]) path = "/tmp/ob-game-hook.sock";
  fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) { gave_up = 1; return; }
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strncpy(addr.sun_path, path, sizeof(addr.sun_path) - 1);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    gave_up = 1;
    return;
  }
  fcntl(fd, F_SETFL, O_NONBLOCK);
  sock = fd;
}

static int write_all(const void *data, size_t len) {
  const unsigned char *p = data;
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(sock, p + off, len - off);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) return -1;
    off += (size_t)n;
  }
  return 0;
}

static void send_frame(int w, int h) {
  unsigned long long ts;
  size_t pixels;
  unsigned char *rgba;
  unsigned char *bgra;
  unsigned char header[28];
  uint32_t width, height, stride, format;
  uint64_t stamp;
  int y;
  if (w < 2 || h < 2 || w > 1920 || h > 1080) return;
  ts = now_ms();
  if (last_ms && ts - last_ms < 33) return;
  connect_once();
  if (sock < 0) return;
  pixels = (size_t)w * (size_t)h * 4;
  rgba = malloc(pixels);
  bgra = malloc(pixels);
  if (!rgba || !bgra) { free(rgba); free(bgra); return; }
  if (!real_glReadPixels) real_glReadPixels = dlsym(RTLD_NEXT, "glReadPixels");
  if (!real_glReadPixels) { free(rgba); free(bgra); return; }
  real_glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, rgba);
  for (y = 0; y < h; y++) {
    unsigned char *src = rgba + (size_t)(h - 1 - y) * (size_t)w * 4;
    unsigned char *dst = bgra + (size_t)y * (size_t)w * 4;
    int x;
    for (x = 0; x < w; x++) {
      dst[x * 4 + 0] = src[x * 4 + 2];
      dst[x * 4 + 1] = src[x * 4 + 1];
      dst[x * 4 + 2] = src[x * 4 + 0];
      dst[x * 4 + 3] = 255;
    }
  }
  memcpy(header, "OBGC", 4);
  width = (uint32_t)w;
  height = (uint32_t)h;
  stride = (uint32_t)w * 4;
  format = 1;
  stamp = ts;
  memcpy(header + 4, &width, 4);
  memcpy(header + 8, &height, 4);
  memcpy(header + 12, &stride, 4);
  memcpy(header + 16, &format, 4);
  memcpy(header + 20, &stamp, 8);
  if (write_all(header, 28) != 0 || write_all(bgra, pixels) != 0) {
    close(sock);
    sock = -1;
    gave_up = 1;
  } else last_ms = ts;
  free(rgba);
  free(bgra);
}

static void capture_viewport(void) {
  int vp[4] = {0, 0, 0, 0};
  if (!real_glGetIntegerv) real_glGetIntegerv = dlsym(RTLD_NEXT, "glGetIntegerv");
  if (!real_glGetIntegerv) return;
  real_glGetIntegerv(GL_VIEWPORT, vp);
  send_frame(vp[2], vp[3]);
}

void glXSwapBuffers(void *dpy, unsigned long drawable) {
  static void (*real_swap)(void *, unsigned long) = NULL;
  capture_viewport();
  if (!real_swap) real_swap = dlsym(RTLD_NEXT, "glXSwapBuffers");
  if (real_swap) real_swap(dpy, drawable);
}

void eglSwapBuffers(void *dpy, void *surface) {
  static void (*real_swap)(void *, void *) = NULL;
  capture_viewport();
  if (!real_swap) real_swap = dlsym(RTLD_NEXT, "eglSwapBuffers");
  if (real_swap) real_swap(dpy, surface);
}
