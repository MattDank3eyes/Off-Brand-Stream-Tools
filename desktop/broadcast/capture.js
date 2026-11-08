'use strict';
// Capture profiles for the one ffmpeg process. A profile is either runnable here or it
// returns a blocker string. Windows and macOS profiles are the commands we would run;
// this Linux tree does not execute them.
const fs = require('fs');

const SOURCES = [
  { id: 'camera', label: 'Camera' },
  { id: 'microphone', label: 'Microphone' },
  { id: 'screen', label: 'Screen' },
  { id: 'test', label: 'Test media' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

const OS_TARGETS = [
  { id: 'linux', label: 'Linux' },
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

function screenPlan(platform, env = process.env) {
  if (platform === 'linux') {
    const wayland = env.WAYLAND_DISPLAY || '';
    const display = env.DISPLAY || '';
    if (!display && wayland) {
      return {
        ok: false,
        blocker: 'Wayland screen capture needs an xdg-desktop-portal ScreenCast session and PipeWire. This build does not open a portal. Test media can still send.',
      };
    }
    if (!display) {
      return { ok: false, blocker: 'No X11 DISPLAY is set, so there is no screen to grab. Test media can still send.' };
    }
    return {
      ok: true,
      runnable: true,
      video: ['-f', 'x11grab', '-draw_mouse', '0', '-video_size', '640x360', '-framerate', '15', '-i', display],
      audio: null,
      note: wayland
        ? 'DISPLAY is set next to Wayland, so the grab is the X11/XWayland screen. A native Wayland window needs the portal, which this build does not open.'
        : 'X11 grab of a 640x360 region at 15 fps. The session user can already read this DISPLAY; there is no extra permission file.',
    };
  }
  if (platform === 'win32') {
    return {
      ok: true,
      runnable: false,
      video: ['-f', 'gdigrab', '-framerate', '15', '-video_size', '640x360', '-i', 'desktop'],
      audio: null,
      note: 'Windows gdigrab at 640x360 and 15 fps. Configured only. Not run from Linux.',
    };
  }
  if (platform === 'darwin') {
    return {
      ok: true,
      runnable: false,
      video: ['-f', 'avfoundation', '-framerate', '15', '-i', 'Capture screen 0:none'],
      audio: null,
      note: 'macOS avfoundation screen input. The device name comes from `ffmpeg -f avfoundation -list_devices true -i ""` on that Mac. Screen Recording permission is required and does not stick on an unsigned build. Configured only. Not run from Linux. This is macOS, not iOS.',
    };
  }
  return { ok: false, blocker: 'This operating system has no screen profile.' };
}

function cameraPlan(platform, env = process.env, exists = fs.existsSync) {
  if (platform === 'linux') {
    const dev = env.BROADCASTER_CAMERA || '/dev/video0';
    if (!exists(dev)) {
      return { ok: false, blocker: `No V4L2 camera at ${dev}. Test media can still send.` };
    }
    return {
      ok: true,
      runnable: true,
      video: ['-f', 'v4l2', '-framerate', '15', '-video_size', '640x360', '-i', dev],
      audio: null,
      note: 'V4L2 camera, 640x360 at 15 fps, one video encoder.',
    };
  }
  if (platform === 'win32') {
    return {
      ok: true,
      runnable: false,
      video: ['-f', 'dshow', '-framerate', '15', '-i', 'video=Integrated Camera'],
      audio: null,
      note: 'Windows DirectShow camera. The device name is a placeholder until `ffmpeg -list_devices true -f dshow -i dummy` is run on that PC. Configured only.',
    };
  }
  if (platform === 'darwin') {
    return {
      ok: true,
      runnable: false,
      video: ['-f', 'avfoundation', '-framerate', '15', '-i', '0:none'],
      audio: null,
      note: 'macOS avfoundation camera index 0. Needs Camera permission. Configured only. Not iOS.',
    };
  }
  return { ok: false, blocker: 'This operating system has no camera profile.' };
}

function microphonePlan(platform, env = process.env, exists = fs.existsSync) {
  if (platform === 'linux') {
    const uid = env.BROADCASTER_UID || (typeof process.getuid === 'function' ? String(process.getuid()) : '');
    const runtime = env.XDG_RUNTIME_DIR || (uid ? `/run/user/${uid}` : '');
    const pulse = runtime ? `${runtime}/pulse/native` : '';
    const pipewire = runtime ? `${runtime}/pipewire-0` : '';
    const pulseOk = pulse && exists(pulse);
    const pipeOk = pipewire && exists(pipewire);
    if (!pulseOk && !pipeOk) {
      return {
        ok: false,
        blocker: 'No PulseAudio socket and no PipeWire socket for this user. Linux microphone capture needs PulseAudio or pipewire-pulse. A generated tone can still ride along with test media.',
      };
    }
    if (!pulseOk && pipeOk) {
      return {
        ok: false,
        blocker: 'PipeWire is running but the Pulse socket is missing. Chromium and ffmpeg use the Pulse protocol; install pipewire-pulse so the socket exists.',
      };
    }
    return {
      ok: true,
      runnable: true,
      video: null,
      audio: ['-f', 'pulse', '-i', 'default'],
      note: 'One audio encoder (AAC) from the default Pulse source. On a PipeWire desktop that source is pipewire-pulse.',
    };
  }
  if (platform === 'win32') {
    return {
      ok: true,
      runnable: false,
      video: null,
      audio: ['-f', 'dshow', '-i', 'audio=Microphone'],
      note: 'Windows DirectShow microphone. Device name is a placeholder. Configured only.',
    };
  }
  if (platform === 'darwin') {
    return {
      ok: true,
      runnable: false,
      video: null,
      audio: ['-f', 'avfoundation', '-i', ':0'],
      note: 'macOS avfoundation default microphone. Needs Microphone permission. Configured only. Not iOS.',
    };
  }
  return { ok: false, blocker: 'This operating system has no microphone profile.' };
}

function testPlan() {
  return {
    ok: true,
    runnable: true,
    video: ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=15'],
    audio: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
    note: 'Generated picture and tone. No camera, microphone, screen, or platform account.',
  };
}

function resolveSource(source, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (source === 'test') return testPlan();
  if (source === 'screen') return screenPlan(platform, env);
  if (source === 'camera') return cameraPlan(platform, env, exists);
  if (source === 'microphone') return microphonePlan(platform, env, exists);
  return { ok: false, blocker: 'Unknown source.' };
}

module.exports = {
  SOURCES, OS_TARGETS, screenPlan, cameraPlan, microphonePlan, testPlan, resolveSource,
};
