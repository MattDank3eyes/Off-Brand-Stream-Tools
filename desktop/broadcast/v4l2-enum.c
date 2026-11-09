/* List V4L2 nodes and the discrete modes each one advertises.
   This is shipped in the AppImage so the machine does not need v4l2-ctl.
   It prints JSON on stdout and does not record video. */
#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/videodev2.h>
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

static sigjmp_buf jump_env;
static volatile sig_atomic_t armed;

static void on_alarm(int sig) {
  (void)sig;
  if (armed) siglongjmp(jump_env, 1);
}

static void json_str(FILE *out, const char *s) {
  fputc('"', out);
  for (; s && *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') {
      fputc('\\', out);
      fputc((int)c, out);
    } else if (c < 0x20) {
      fprintf(out, "\\u%04x", c);
    } else {
      fputc((int)c, out);
    }
  }
  fputc('"', out);
}

static void read_text(const char *path, char *buf, size_t n) {
  FILE *f = fopen(path, "r");
  buf[0] = 0;
  if (!f) return;
  if (!fgets(buf, (int)n, f)) buf[0] = 0;
  fclose(f);
  size_t len = strlen(buf);
  while (len && (buf[len - 1] == '\n' || buf[len - 1] == '\r' || buf[len - 1] == ' ')) buf[--len] = 0;
}

static void fourcc(unsigned int fmt, char out[8]) {
  out[0] = (char)(fmt & 0xff);
  out[1] = (char)((fmt >> 8) & 0xff);
  out[2] = (char)((fmt >> 16) & 0xff);
  out[3] = (char)((fmt >> 24) & 0xff);
  out[4] = 0;
  for (int i = 0; i < 4; i++) if (!isprint((unsigned char)out[i])) out[i] = '?';
}

static int cmp_node(const void *a, const void *b) {
  const char *const *sa = a;
  const char *const *sb = b;
  int na = atoi((*sa) + 5);
  int nb = atoi((*sb) + 5);
  return na - nb;
}

static void emit_fps_mode(FILE *out, int *first, const char *cc, int w, int h, double fps, int stepwise) {
  if (!*first) fputc(',', out);
  *first = 0;
  fprintf(out, "{\"fourcc\":");
  json_str(out, cc);
  if (stepwise) {
    fprintf(out, ",\"stepwise\":true,\"width\":0,\"height\":0,\"fps\":0,\"minWidth\":%d,\"minHeight\":%d,\"maxWidth\":%d,\"maxHeight\":%d}", w, h, w, h);
    return;
  }
  fprintf(out, ",\"stepwise\":false,\"width\":%d,\"height\":%d,\"fps\":%.4f}", w, h, fps);
}

static double interval_fps(unsigned num, unsigned den) {
  if (!num || !den) return 0;
  double fps = (double)den / (double)num;
  /* Some drivers store the fraction backwards (30/1 instead of 1/30). */
  if (fps < 1.0) {
    double inverted = (double)num / (double)den;
    if (inverted >= 1.0 && inverted <= 240.0) return inverted;
  }
  return fps;
}

static int jpeg_fourcc(const char *cc) {
  return strcmp(cc, "MJPG") == 0 || strcmp(cc, "JPEG") == 0;
}

static void emit_mark(FILE *out, int *first, const char *cc, int w, int h, double fps, int *count) {
  if (*count >= 400) return;
  emit_fps_mode(out, first, cc, w, h, fps, 0);
  (*count)++;
}

static void emit_intervals(FILE *out, int fd, unsigned int pix, int w, int h, const char *cc, int *first, int *count) {
  struct v4l2_frmivalenum ival;
  memset(&ival, 0, sizeof(ival));
  ival.pixel_format = pix;
  ival.width = w;
  ival.height = h;
  ival.index = 0;
  if (ioctl(fd, VIDIOC_ENUM_FRAMEINTERVALS, &ival) < 0) {
    emit_mark(out, first, cc, w, h, 0, count);
    return;
  }
  if (ival.type != V4L2_FRMIVAL_TYPE_DISCRETE) {
    double a = interval_fps(ival.stepwise.min.numerator, ival.stepwise.min.denominator);
    double b = interval_fps(ival.stepwise.max.numerator, ival.stepwise.max.denominator);
    double lo = a < b ? a : b;
    double hi = a > b ? a : b;
    double marks[] = { 60, 59.94, 30, 24, 20, 15, 10, 7.5, 5, hi };
    int emitted = 0;
    for (unsigned m = 0; m < sizeof(marks) / sizeof(marks[0]); m++) {
      if (marks[m] + 0.2 < lo || marks[m] - 0.2 > hi) continue;
      emit_mark(out, first, cc, w, h, marks[m], count);
      emitted = 1;
    }
    if (!emitted) emit_mark(out, first, cc, w, h, hi > 0 ? hi : 0, count);
    return;
  }
  while (*count < 400) {
    emit_mark(out, first, cc, w, h, interval_fps(ival.discrete.numerator, ival.discrete.denominator), count);
    ival.index++;
    if (ioctl(fd, VIDIOC_ENUM_FRAMEINTERVALS, &ival) < 0) break;
    if (ival.type != V4L2_FRMIVAL_TYPE_DISCRETE) break;
  }
}

static void emit_modes(FILE *out, int fd, int type) {
  int first = 1;
  int count = 0;
  fputc('[', out);
  /* MJPEG first. A C920 lists dozens of YUYV sizes, and a small cap used to drop 1080p MJPEG. */
  for (int pass = 0; pass < 2; pass++) {
  for (unsigned i = 0; i < 32 && count < 400; i++) {
    struct v4l2_fmtdesc fmt;
    memset(&fmt, 0, sizeof(fmt));
    fmt.index = i;
    fmt.type = type;
    if (ioctl(fd, VIDIOC_ENUM_FMT, &fmt) < 0) break;
    char cc[8];
    fourcc(fmt.pixelformat, cc);
    if (pass == 0 && !jpeg_fourcc(cc)) continue;
    if (pass == 1 && jpeg_fourcc(cc)) continue;
    for (unsigned s = 0; s < 48 && count < 400; s++) {
      struct v4l2_frmsizeenum size;
      memset(&size, 0, sizeof(size));
      size.index = s;
      size.pixel_format = fmt.pixelformat;
      if (ioctl(fd, VIDIOC_ENUM_FRAMESIZES, &size) < 0) break;
      if (size.type != V4L2_FRMSIZE_TYPE_DISCRETE) {
        if (!first) fputc(',', out);
        first = 0;
        fprintf(out, "{\"fourcc\":");
        json_str(out, cc);
        fprintf(out, ",\"stepwise\":true,\"width\":0,\"height\":0,\"fps\":0,\"minWidth\":%u,\"minHeight\":%u,\"maxWidth\":%u,\"maxHeight\":%u}",
          size.stepwise.min_width, size.stepwise.min_height, size.stepwise.max_width, size.stepwise.max_height);
        count++;
        continue;
      }
      emit_intervals(out, fd, fmt.pixelformat, (int)size.discrete.width, (int)size.discrete.height, cc, &first, &count);
    }
  }
  }
  fputc(']', out);
}

static void probe_node(FILE *out, const char *node, int *first_node) {
  char path[64];
  char name[128];
  char product[160];
  char sys[256];
  snprintf(path, sizeof(path), "/dev/%s", node);
  snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/name", node);
  read_text(sys, name, sizeof(name));
  snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/device/../product", node);
  read_text(sys, product, sizeof(product));
  if (!product[0]) {
    snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/device/product", node);
    read_text(sys, product, sizeof(product));
  }

  if (!*first_node) fputc(',', out);
  *first_node = 0;
  fprintf(out, "{\"path\":");
  json_str(out, path);
  fprintf(out, ",\"name\":");
  json_str(out, name[0] ? name : node);
  char index_text[16];
  char usb[512];
  char link[512];
  snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/index", node);
  read_text(sys, index_text, sizeof(index_text));
  snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/device", node);
  {
    ssize_t nlink = readlink(sys, link, sizeof(link) - 1);
    if (nlink < 0) usb[0] = 0;
    else {
      link[nlink] = 0;
      const char *usb_at = strstr(link, "usb");
      snprintf(usb, sizeof(usb), "%s", usb_at ? usb_at : link);
    }
  }

  char idVendor[8];
  char idProduct[8];
  snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/device/../idVendor", node);
  read_text(sys, idVendor, sizeof(idVendor));
  snprintf(sys, sizeof(sys), "/sys/class/video4linux/%s/device/../idProduct", node);
  read_text(sys, idProduct, sizeof(idProduct));
  char usb_id[20];
  usb_id[0] = 0;
  if (idVendor[0] && idProduct[0]) snprintf(usb_id, sizeof(usb_id), "%s:%s", idVendor, idProduct);
  fprintf(out, ",\"product\":");
  json_str(out, product);
  fprintf(out, ",\"usbId\":");
  json_str(out, usb_id);
  fprintf(out, ",\"index\":%d,\"usb\":", index_text[0] ? atoi(index_text) : -1);
  json_str(out, usb);

  int fd = -1;
  const char *open_error = "";
  armed = 1;
  if (sigsetjmp(jump_env, 1) != 0) {
    if (fd >= 0) close(fd);
    fd = -1;
    open_error = "opening this node timed out";
  } else {
    alarm(3);
    fd = open(path, O_RDWR | O_NONBLOCK);
    if (fd < 0 && (errno == EACCES || errno == EPERM)) {
      int saved = errno;
      fd = open(path, O_RDONLY | O_NONBLOCK);
      if (fd < 0) errno = saved;
    }
    alarm(0);
  }
  armed = 0;

  int capture = 0;
  int metadata = 0;
  int multi = 0;
  char driver[32];
  driver[0] = 0;
  if (fd < 0 && !open_error[0]) {
    if (errno == EACCES || errno == EPERM) open_error = "permission denied. This account cannot open the device. It may need to be in the video group.";
    else if (errno == EBUSY) open_error = "the device is busy";
    else if (errno == ENOENT || errno == ENODEV) open_error = "the device node is not present";
    else open_error = "the device did not open";
  }

  int fmt_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
  if (fd >= 0) {
    struct v4l2_capability cap;
    memset(&cap, 0, sizeof(cap));
    if (ioctl(fd, VIDIOC_QUERYCAP, &cap) == 0) {
      unsigned int caps = (cap.capabilities & V4L2_CAP_DEVICE_CAPS) ? cap.device_caps : cap.capabilities;
      capture = (caps & (V4L2_CAP_VIDEO_CAPTURE | V4L2_CAP_VIDEO_CAPTURE_MPLANE)) ? 1 : 0;
      metadata = (caps & V4L2_CAP_META_CAPTURE) ? 1 : 0;
      multi = (caps & V4L2_CAP_VIDEO_CAPTURE_MPLANE) && !(caps & V4L2_CAP_VIDEO_CAPTURE) ? 1 : 0;
      if (multi) fmt_type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE;
      snprintf(driver, sizeof(driver), "%.16s", cap.driver);
    } else if (errno == ENOTTY) {
      open_error = "Inappropriate ioctl for device. This node is not a picture source.";
    } else if (!capture) {
      open_error = "the device opened and did not report capture capability";
    }
  }

  fprintf(out, ",\"driver\":");
  json_str(out, driver);
  fprintf(out, ",\"capture\":%s,\"metadata\":%s,\"openError\":", capture ? "true" : "false", metadata ? "true" : "false");
  json_str(out, open_error);
  fprintf(out, ",\"modes\":");
  if (fd >= 0 && capture) emit_modes(out, fd, fmt_type);
  else fprintf(out, "[]");
  fputc('}', out);
  if (fd >= 0) close(fd);
}

int main(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_alarm;
  sigaction(SIGALRM, &sa, NULL);

  char *nodes[64];
  int n = 0;
  DIR *dir = opendir("/sys/class/video4linux");
  if (dir) {
    struct dirent *ent;
    while ((ent = readdir(dir)) && n < 64) {
      if (strncmp(ent->d_name, "video", 5) != 0) continue;
      if (!isdigit((unsigned char)ent->d_name[5])) continue;
      nodes[n++] = strdup(ent->d_name);
    }
    closedir(dir);
  }
  dir = opendir("/dev");
  if (dir) {
    struct dirent *ent;
    while ((ent = readdir(dir)) && n < 64) {
      if (strncmp(ent->d_name, "video", 5) != 0) continue;
      if (!isdigit((unsigned char)ent->d_name[5])) continue;
      int seen = 0;
      for (int i = 0; i < n; i++) if (strcmp(nodes[i], ent->d_name) == 0) seen = 1;
      if (!seen) nodes[n++] = strdup(ent->d_name);
    }
    closedir(dir);
  }
  qsort(nodes, (size_t)n, sizeof(nodes[0]), cmp_node);
  fputs("{\"tool\":\"v4l2-enum\",\"nodes\":[", stdout);
  int first = 1;
  for (int i = 0; i < n; i++) probe_node(stdout, nodes[i], &first);
  fputs("]}\n", stdout);
  for (int i = 0; i < n; i++) free(nodes[i]);
  return 0;
}
