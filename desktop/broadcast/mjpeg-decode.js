'use strict';
// Capture-card MJPEG stays on the software decoder. mjpeg_cuvid decoded a generated
// frame on DankEncoder and then hung forever on the MiraBox, ignoring SIGTERM.
// That generated-frame probe is not a reason to select the hardware decoder.
// H.264 encoding is chosen separately and can still be NVENC.

async function probeMjpegDecode() {
  return {
    id: 'software',
    detail: 'V4L2 MJPEG is decoded in software. mjpeg_cuvid is not used on a capture card, because it hangs on empty MiraBox packets instead of exiting. H.264 encoding can still use NVENC.',
  };
}

module.exports = { probeMjpegDecode };
