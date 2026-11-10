'use strict';
// One input for the single ffmpeg process. Live Linux discovery uses xrandr, /dev/video*,
// the session bus, and ffmpeg -devices. Windows and macOS commands are built from device
// names, and those lists are not executed from Linux.
const fs = require('fs');
const { spawnSync } = require('child_process');
const { LADDER } = require('./ladder');
const { discover, x11GrabArgs, gdigrabArgs, dshowArgs, avfoundationArgs, listCameras, micStatus } = require('./devices');
const { captureCardPlan } = require('./v4l2');
const { x11ScreenVideo, x11WindowVideo, portalVideo, DESKTOP_W, DESKTOP_H, DESKTOP_FPS } = require('./desktop-grab');
const { waylandSession } = require('./session');
const { mixAudio } = require('./audio-devices');
const { OVERLAY_W, OVERLAY_H, overlayFilter } = require('./composite');

const BACKGROUND_REMOVAL = Object.freeze({
  available: false,
  appliesTo: 'a face camera selected separately from the capture card',
  notAppliedTo: 'capture-card video',
  note: 'Person cutout is not in this build. It will not run on the capture card. A later version can open one face camera, composite it, then use this same single encode.',
});

const SOURCES = [
  { id: 'camera', label: 'Camera' },
  { id: 'capture', label: 'Capture card' },
  { id: 'microphone', label: 'Microphone' },
  { id: 'screen', label: 'Screen' },
  { id: 'window', label: 'Window' },
  { id: 'test', label: 'Test media' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

const OS_TARGETS = [
  { id: 'linux', label: 'Linux' },
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

function lockCameraExposure(devicePath) {
  if (!devicePath) return;
  try {
    spawnSync('v4l2-ctl', ['-d', devicePath, '-c', 'exposure_dynamic_framerate=0'], { timeout: 1500, stdio: 'ignore' });
  } catch { /* v4l2-ctl is optional. The C920 still opens as MJPEG. */ }
}

function cameraOpenPlan(device, mode) {
  if (!device || !device.path || !mode) {
    return { ok: false, executed: false, runnable: false, blocker: 'Select a face camera and 1080p30 or 720p30 MJPEG.' };
  }
  const video = faceInput(device, mode);
  if (mode && mode.ffmpegFormat === 'mjpeg') {
    const at = video.indexOf('-i');
    video.splice(at, 0, '-fflags', '+discardcorrupt+genpts+igndts', '-err_detect', 'ignore_err');
  }
  return {
    ok: true,
    runnable: true,
    executed: true,
    video,
    audio: null,
    videoFilter: '',
    outputRate: mode ? { width: mode.width, height: mode.height, fps: mode.fps } : null,
    note: `${device && device.name || 'Camera'} opens as MJPEG. exposure_dynamic_framerate=0 is set when v4l2-ctl is present so low light does not drop the C920 to 15 fps.`,
  };
}

function faceInput(device, mode) {
  const devPath = device && device.path;
  if (!devPath) return [];
  const video = ['-thread_queue_size', '512', '-f', 'v4l2'];
  if (mode && mode.ffmpegFormat) video.push('-input_format', mode.ffmpegFormat);
  if (mode && mode.fps) video.push('-framerate', String(mode.fps));
  if (mode && mode.width && mode.height) video.push('-video_size', `${mode.width}x${mode.height}`);
  video.push('-i', devPath);
  return video;
}

function testPlan() {
  return {
    ok: true,
    runnable: true,
    executed: true,
    video: ['-f', 'lavfi', '-i', `testsrc=size=${LADDER.width}x${LADDER.height}:rate=${LADDER.fps}`],
    audio: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
    note: `Generated ${LADDER.width}x${LADDER.height} picture at ${LADDER.fps} fps and a tone. No camera, microphone, screen, or platform account.`,
  };
}

function foreignScreen(platform) {
  if (platform === 'win32') {
    return {
      ok: true,
      runnable: false,
      executed: false,
      video: gdigrabArgs(),
      audio: null,
      note: `Windows gdigrab at ${LADDER.width}x${LADDER.height} and ${LADDER.fps} fps was not run. On Windows the app lists DirectShow devices first, then opens the grab. This process did not.`,
    };
  }
  if (platform === 'darwin') {
    return {
      ok: true,
      runnable: false,
      executed: false,
      video: avfoundationArgs(null, null),
      audio: null,
      note: 'macOS avfoundation was not run. Device indexes come from ffmpeg -f avfoundation -list_devices on that Mac. Screen Recording, Camera, and Microphone are separate prompts. An Intel Mac and an Apple Silicon Mac are separate runs. This is macOS, not iOS.',
    };
  }
  return { ok: false, executed: false, blocker: 'This operating system has no screen profile.' };
}

function cameraPlan(platform, env = process.env, exists = fs.existsSync) {
  if (platform === 'linux') {
    const found = listCameras(exists);
    const dev = env.BROADCASTER_CAMERA && exists(env.BROADCASTER_CAMERA) ? env.BROADCASTER_CAMERA : found[0];
    if (!dev) return { ok: false, executed: true, blocker: 'No V4L2 camera was found under /dev/video*. Test media can still send.' };
    return {
      ok: true, runnable: true, executed: true,
      video: ['-f', 'v4l2', '-framerate', String(LADDER.fps), '-video_size', `${LADDER.width}x${LADDER.height}`, '-i', dev],
      audio: null,
      note: `V4L2 ${dev} at ${LADDER.width}x${LADDER.height}, ${LADDER.fps} fps.`,
    };
  }
  if (platform === 'win32') {
    return { ok: true, runnable: false, executed: false, video: dshowArgs('video-device', 'video'), audio: null, note: 'Windows DirectShow camera list was not run from this process.' };
  }
  if (platform === 'darwin') {
    return { ok: true, runnable: false, executed: false, video: avfoundationArgs(0, null), audio: null, note: 'macOS camera list was not run. Not iOS.' };
  }
  return { ok: false, blocker: 'This operating system has no camera profile.' };
}

function microphonePlan(platform, env = process.env, exists = fs.existsSync) {
  if (platform === 'linux') {
    const mic = micStatus(env, exists);
    if (!mic.pulse && !mic.pipewire) {
      return { ok: false, executed: true, blocker: 'No PulseAudio socket and no PipeWire socket for this user. Linux microphone capture needs PulseAudio or pipewire-pulse. A generated tone can still ride with test media.' };
    }
    if (!mic.pulse && mic.pipewire) {
      return { ok: false, executed: true, blocker: 'PipeWire is running but the Pulse socket is missing. This ffmpeg captures microphones through the Pulse protocol. Install pipewire-pulse so that socket exists.' };
    }
    return { ok: true, runnable: true, executed: true, video: null, audio: ['-f', 'pulse', '-i', 'default'], note: 'Default Pulse source. On a PipeWire desktop that source is pipewire-pulse.' };
  }
  if (platform === 'win32') {
    return { ok: true, runnable: false, executed: false, video: null, audio: dshowArgs('audio-device', 'audio'), note: 'Windows microphone list was not run from this process.' };
  }
  if (platform === 'darwin') {
    return { ok: true, runnable: false, executed: false, video: null, audio: avfoundationArgs(null, 0), note: 'macOS microphone list was not run. Needs the Microphone prompt. Not iOS.' };
  }
  return { ok: false, blocker: 'This operating system has no microphone profile.' };
}

function applySoftwareMjpeg(plan, mode) {
  if (!plan || !plan.ok || !mode || mode.ffmpegFormat !== 'mjpeg') return plan;
  plan.decode = { id: 'software', detail: 'V4L2 MJPEG is decoded in software. mjpeg_cuvid is not used.' };
  plan.note += ' MJPEG is decoded in software. mjpeg_cuvid is not used.';
  return plan;
}

function decorateLive(plan, opts, mainPath) {
  if (opts.preview) {
    plan.audio = null;
    plan.note += ' Preview is one video frame and does not open an audio device.';
    return plan;
  }
  const face = opts.face && opts.face.device;
  if (face && mainPath && face.path === mainPath) {
    return { ok: false, executed: false, runnable: false, blocker: 'The face camera and the picture are the same device. Pick a different face camera, or leave it off.' };
  }
  if (face && opts.face.cutout && !opts.face.modelReady) {
    return { ok: false, executed: false, runnable: false, blocker: 'Face cutout is not available because the segmentation model did not load.' };
  }
  const faceOn = !!face;
  const mix = mixAudio({ ...(opts.audioMix || {}), firstAudioIndex: faceOn ? 2 : 1 });
  if (mix.error) return { ok: false, executed: false, runnable: false, blocker: mix.error };
  plan.audioInputs = mix.inputs;
  plan.audioFilter = mix.filter;
  plan.levels = mix.levels || {};
  if (faceOn && opts.face.cutout) {
    plan.facePipe = { width: OVERLAY_W, height: OVERLAY_H, fps: 15 };
    plan.faceCutout = { video: faceInput(face, opts.face.mode), width: OVERLAY_W, height: OVERLAY_H };
    plan.overlayGraph = overlayFilter(1, 0, false);
  } else if (faceOn) {
    plan.faceVideo = faceInput(face, opts.face.mode);
    plan.overlayGraph = overlayFilter(1, 0, true);
  }
  const faceNote = faceOn
    ? (opts.face.cutout ? 'Face cutout is on for the face camera only. The capture card is not segmented. The screen and window are not segmented.' : 'The face camera is overlaid without cutout.')
    : 'No face camera is overlaid.';
  plan.note = `${plan.note} ${mix.note} ${faceNote}`;
  return plan;
}

function desktopPlan(desktop, env) {
  if (!desktop || !desktop.id) return { ok: false, executed: false, runnable: false, blocker: 'Select a screen or a window.' };
  if (waylandSession(env)) {
    if (desktop.backend !== 'portal') {
      return {
        ok: false, executed: true, runnable: false,
        blocker: 'This session is Wayland. Screen and Window use the desktop portal. x11grab is not used, because it only sees XWayland clients.',
      };
    }
  }
  if (desktop.backend === 'portal') {
    return {
      ok: true,
      runnable: true,
      executed: true,
      video: portalVideo(),
      stdinFrames: true,
      audio: null,
      outputRate: { width: DESKTOP_W, height: DESKTOP_H, fps: DESKTOP_FPS },
      note: `Wayland ${desktop.kind} "${desktop.name}" is read through the desktop portal at ${DESKTOP_W}x${DESKTOP_H} and ${DESKTOP_FPS} fps, then encoded once. X11 grab is not used for this source.`,
    };
  }
  if (!env.DISPLAY) return { ok: false, executed: true, runnable: false, blocker: 'No X11 DISPLAY is set, so x11grab cannot open this screen or window.' };
  let video;
  try {
    video = desktop.kind === 'window' ? x11WindowVideo(env.DISPLAY, desktop) : x11ScreenVideo(env.DISPLAY, desktop);
  } catch (e) {
    return { ok: false, executed: false, runnable: false, blocker: e.message };
  }
  return {
    ok: true,
    runnable: true,
    executed: true,
    video,
    audio: null,
    outputRate: { width: DESKTOP_W, height: DESKTOP_H, fps: DESKTOP_FPS },
    note: `X11 ${desktop.kind} "${desktop.name}" is grabbed at up to ${DESKTOP_W}x${DESKTOP_H} and ${DESKTOP_FPS} fps. On a Wayland session this sees XWayland clients only.`,
  };
}

function screenFromDiscovery(info, env) {
  if (waylandSession(env)) {
    return {
      ok: false, executed: true, runnable: false,
      blocker: 'This session is Wayland. Choose Screen or Window so the desktop portal can open. x11grab is not used.',
    };
  }
  if (!info.screens.length) {
    const why = info.screensError ? ` ${info.screensError}` : '';
    const portal = info.wayland && info.wayland.blocker ? ` ${info.wayland.blocker}` : '';
    if (!env.DISPLAY && info.wayland) return { ok: false, executed: !!info.wayland.executed, blocker: (info.wayland.blocker || 'No X11 DISPLAY.') + why };
    return { ok: false, executed: true, blocker: `xrandr listed no connected output.${why}${portal}`.trim() };
  }
  const screen = info.screens[0];
  const grab = x11GrabArgs(env.DISPLAY, screen);
  const waylandNote = info.wayland && !info.wayland.ok ? ` ${info.wayland.blocker}` : '';
  return {
    ok: true,
    runnable: true,
    executed: true,
    video: grab.video,
    audio: null,
    screen,
    note: `xrandr lists ${screen.name} at ${screen.width}x${screen.height}. This send grabs ${grab.size.width}x${grab.size.height} at ${LADDER.fps} fps from ${screen.x},${screen.y}.${waylandNote}`,
  };
}

async function prepareSource(source, opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  if (source === 'test') return testPlan();
  if (source === 'capture' || source === 'camera') {
    const picked = source === 'camera' ? (opts.face || opts.capture) : opts.capture;
    if (!picked || !picked.device || !picked.mode) {
      return { ok: false, executed: false, runnable: false, blocker: source === 'camera' ? 'Select a face camera and 1080p30 or 720p30 MJPEG.' : 'Select the capture card and 1080p60 or 1080p30.' };
    }
    if (source === 'capture' && picked.device.role && picked.device.role !== 'capture-card') {
      return { ok: false, executed: false, runnable: false, blocker: 'No capture card connected. A webcam is not opened as the capture card.' };
    }
    if (source === 'camera') lockCameraExposure(picked.device.path);
    const plan = source === 'camera'
      ? cameraOpenPlan(picked.device, picked.mode)
      : captureCardPlan({ device: picked.device, mode: picked.mode });
    if (!plan.ok) return plan;
    if (source === 'camera') applySoftwareMjpeg(plan, picked && picked.mode);
    else plan.decode = { id: 'software', detail: 'The capture card is BGR24 from libv4l2. mjpeg_cuvid is not used.' };
    return decorateLive(plan, source === 'camera' ? { ...opts, face: null } : opts, picked.device.path);
  }
  if (source === 'microphone') return microphonePlan(platform, env, opts.exists || fs.existsSync);
  if (source === 'screen' || source === 'window') {
    if (platform !== 'linux') return foreignScreen(platform);
    if (opts.desktop) {
      const plan = desktopPlan(opts.desktop, env);
      if (!plan.ok) return plan;
      return decorateLive(plan, opts, '');
    }
    const info = opts.discovery || await discover({ platform, env, exists: opts.exists });
    if (source === 'window') return { ok: false, executed: true, runnable: false, blocker: 'Select a window. No window is opened until you do.' };
    return screenFromDiscovery(info, env);
  }
  return { ok: false, blocker: 'Unknown source.' };
}

function screenPlan(platform, env = process.env, discovery) {
  if (platform !== 'linux') return foreignScreen(platform);
  if (!env.DISPLAY) {
    return { ok: false, executed: false, blocker: 'No X11 DISPLAY is set. A Wayland portal check has to be run separately before a PipeWire node can be opened.' };
  }
  if (!discovery) {
    return { ok: false, executed: false, blocker: 'Pass an xrandr discovery result. DISPLAY alone is not a capture.' };
  }
  return screenFromDiscovery(discovery, env);
}

module.exports = {
  SOURCES, OS_TARGETS, LADDER, BACKGROUND_REMOVAL, testPlan, cameraPlan, microphonePlan, foreignScreen, screenPlan, prepareSource, screenFromDiscovery,
};
