'use strict';
// Local fan-out destinations for the broadcaster milestone.
// Each id is a file the relay writes. Nothing here is a platform login or a stream key.
// Labels stay A-Z. Remote URLs are rejected until destination secrets can live in the OS
// keychain (see desktop/secret.js) and are passed only inside the main process, never as
// argv, never in the renderer bundle, and never in a log line.

const SINKS = [
  { id: 'antislave', label: 'AntiSlave' },
  { id: 'kick', label: 'Kick' },
  { id: 'rumble', label: 'Rumble' },
  { id: 'twitch', label: 'Twitch' },
  { id: 'x', label: 'X' },
  { id: 'youtube', label: 'YouTube' },
].sort((a, b) => a.label.localeCompare(b.label, 'en'));

const BY_ID = new Map(SINKS.map((s) => [s.id, s]));

function assertSinkId(id) {
  if (typeof id !== 'string' || !BY_ID.has(id)) {
    const err = new Error('destination must be one of the local test sinks');
    err.code = 'LOCAL_SINK_ONLY';
    throw err;
  }
  return BY_ID.get(id);
}

// Any future remote target has to come through a keychain lookup, not a URL or a key pasted
// into the client. This milestone refuses that shape outright.
function assertNotRemote(value) {
  const s = String(value ?? '');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /\b(rtmps?|srt):/i.test(s) || /stream[_-]?key|pass(word|phrase)|secret|auth(orization)?/i.test(s)) {
    const err = new Error('remote destinations are not enabled');
    err.code = 'REMOTE_DESTINATION_DISABLED';
    throw err;
  }
}

module.exports = { SINKS, assertSinkId, assertNotRemote };
