/* Vulkan implicit layer. The loader enables it only when OB_VKCAPTURE=1.
 * If this app is not listening, connect() is attempted once and then presents
 * pass straight through. No command buffers are recorded into the game. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

typedef void *VkInstance;
typedef int32_t VkResult;
typedef void *(*PFN_vkGetInstanceProcAddr)(VkInstance, const char *);
typedef void *(*PFN_vkGetDeviceProcAddr)(void *, const char *);
typedef void *(*PFN_vkGetPhysicalDeviceProcAddr)(void *, const char *);
typedef VkResult (*PFN_vkQueuePresentKHR)(void *, const void *);

typedef struct VkNegotiateLayerInterface {
  uint32_t sType;
  void *pNext;
  uint32_t loaderLayerInterfaceVersion;
  PFN_vkGetInstanceProcAddr pfnGetInstanceProcAddr;
  PFN_vkGetDeviceProcAddr pfnGetDeviceProcAddr;
  PFN_vkGetPhysicalDeviceProcAddr pfnGetPhysicalDeviceProcAddr;
} VkNegotiateLayerInterface;

static PFN_vkGetInstanceProcAddr next_gipa;
static PFN_vkQueuePresentKHR next_present;
static int gave_up;
static int failures;
static int sock_fd = -1;
static int hello_sent;

static int capture_enabled(void) {
  const char *value = getenv("OB_VKCAPTURE");
  return value && value[0] == '1' && value[1] == '\0';
}

static void send_hello(void) {
  char path[256];
  ssize_t n;
  const char *base;
  uint32_t len;
  unsigned char buf[216];
  if (hello_sent || sock_fd < 0) return;
  n = readlink("/proc/self/exe", path, sizeof(path) - 1);
  if (n < 0) n = 0;
  path[n] = 0;
  base = strrchr(path, '/');
  base = base ? base + 1 : path;
  len = (uint32_t)strlen(base);
  if (len > 200) len = 200;
  memcpy(buf, "OBGH", 4);
  memcpy(buf + 4, &len, 4);
  memcpy(buf + 8, base, len);
  if (send(sock_fd, buf, 8 + len, MSG_NOSIGNAL) < 0) {
    close(sock_fd);
    sock_fd = -1;
    gave_up = 1;
    return;
  }
  hello_sent = 1;
}

/* One failed connect is enough. Later presents do not retry. */
static void try_connect(void) {
  struct sockaddr_un addr;
  int fd;
  if (gave_up || sock_fd >= 0 || !capture_enabled()) return;
  if (failures >= 1) {
    gave_up = 1;
    return;
  }
  fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) {
    failures += 1;
    gave_up = 1;
    return;
  }
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strncpy(addr.sun_path, "/tmp/ob-game-hook.sock", sizeof(addr.sun_path) - 1);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    failures += 1;
    gave_up = 1;
    close(fd);
    return;
  }
  sock_fd = fd;
  send_hello();
}

static VkResult wrap_present(void *queue, const void *info) {
  try_connect();
  if (next_present) return next_present(queue, info);
  return 0;
}

static void *layer_gipa(VkInstance instance, const char *name) {
  if (name && strcmp(name, "vkGetInstanceProcAddr") == 0) return (void *)layer_gipa;
  if (name && strcmp(name, "vkQueuePresentKHR") == 0 && capture_enabled()) {
    if (!next_present && next_gipa) next_present = (PFN_vkQueuePresentKHR)next_gipa(instance, name);
    if (next_present) return (void *)wrap_present;
  }
  return next_gipa ? next_gipa(instance, name) : NULL;
}

__attribute__((visibility("default"))) VkResult vkNegotiateLoaderLayerInterfaceVersion(VkNegotiateLayerInterface *version) {
  if (!version || version->loaderLayerInterfaceVersion < 2) return -3;
  next_gipa = version->pfnGetInstanceProcAddr;
  version->pfnGetInstanceProcAddr = layer_gipa;
  version->loaderLayerInterfaceVersion = 2;
  return 0;
}
