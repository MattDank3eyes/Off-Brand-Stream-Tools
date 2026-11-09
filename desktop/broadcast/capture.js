'use strict';
// One input for the single ffmpeg process. Live Linux discovery uses xrandr, /dev/video*,
// the session bus, and ffmpeg -devices. Windows and macOS commands are built from device
// names, and those lists are not executed from Linux.
const fs = require('fs');
const { LADDER } = require('./ladder');
const { discover, x11GrabArgs, gdigrabArgs, dshowArgs, avfoundationArgs, listCameras, micStatus } = require('./devices');
const { captureCardPlan } = require('./v4l2');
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
  { id: 'test', label: 'Test media' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

const OS_TARGETS = [
  { id: 'linux', label: 'Linux' },
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

function faceInput(device, mode) {
  const devPath = device.path;
  const video = ['-f', 'v4l2'];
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

function screenFromDiscovery(info, env) {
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
  if (source === 'capture') {
    const plan = captureCardPlan({ device: opts.capture && opts.capture.device, mode: opts.capture && opts.capture.mode });
    if (!plan.ok) return plan;
    if (opts.capture.mode && opts.capture.mode.ffmpegFormat === 'mjpeg') {
      plan.decode = opts.mjpegDecode && opts.mjpegDecode.id ? opts.mjpegDecode : { id: 'software', detail: 'MJPEG is decoded in software.' };
      if (plan.decode.id === 'nvdec') plan.video = ['-hwaccel', 'cuda', '-c:v', 'mjpeg_cuvid', ...plan.video];
      else if (plan.decode.id === 'vaapi' && plan.decode.device && /^\/dev\/dri\/renderD\d+$/.test(plan.decode.device)) {
        plan.video = ['-hwaccel', 'vaapi', '-hwaccel_device', plan.decode.device, ...plan.video];
      }
      plan.note += plan.decode.id === 'software'
        ? ' MJPEG is decoded in software in this process.'
        : ` MJPEG is decoded with ${plan.decode.id} before the one H.264 encode.`;
    }
    if (opts.preview) {
      plan.audio = null;
      plan.note += ' Preview is one video frame and does not open an audio device.';
      return plan;
    }
    const face = opts.face && opts.face.device;
    if (face && face.path === opts.capture.device.path) {
      return { ok: false, executed: false, runnable: false, blocker: 'The face camera and the capture card are the same device. The capture card is not cut out.' };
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
      plan.faceCutout = {
        video: faceInput(face, opts.face.mode),
        width: OVERLAY_W,
        height: OVERLAY_H,
      };
      plan.overlayGraph = overlayFilter(1, 0, false);
    } else if (faceOn) {
      plan.faceVideo = faceInput(face, opts.face.mode);
      plan.overlayGraph = overlayFilter(1, 0, true);
    }
    plan.note = `${plan.note} ${mix.note} ${faceOn ? (opts.face.cutout ? 'Face cutout is on for the face camera only. The capture card is not segmented.' : 'The face camera is overlaid without cutout.') : 'No face camera is overlaid.'}`;
    return plan;
  }
  if (source === 'camera') return cameraPlan(platform, env, opts.exists || fs.existsSync);
  if (source === 'microphone') return microphonePlan(platform, env, opts.exists || fs.existsSync);
  if (source === 'screen') {
    if (platform !== 'linux') return foreignScreen(platform);
    const info = opts.discovery || await discover({ platform, env, exists: opts.exists });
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
