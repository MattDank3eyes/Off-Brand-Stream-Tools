'use strict';
// Log lines from ffmpeg or our own status must not keep a token or a stream key.
function redact(text, secrets) {
  let out = String(text ?? '')
    .replace(/(bearer\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/((?:token|secret|password|passphrase|stream[_-]?key|authorization)[=:\s]+)[^\s&"']+/gi, '$1[redacted]')
    .replace(/rtmps?:\/\/\S+/gi, 'rtmp://[redacted]');
  const list = Array.isArray(secrets) ? secrets : secrets ? [secrets] : [];
  for (const secret of list) {
    if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  return out;
}

module.exports = { redact };
