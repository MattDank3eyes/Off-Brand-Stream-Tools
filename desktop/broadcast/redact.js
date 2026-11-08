'use strict';
// Log lines from ffmpeg or our own status must not keep a token or a stream key.
function redact(text) {
  return String(text ?? '')
    .replace(/(bearer\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/((?:token|secret|password|passphrase|stream[_-]?key|authorization)[=:\s]+)[^\s&"']+/gi, '$1[redacted]');
}

module.exports = { redact };
