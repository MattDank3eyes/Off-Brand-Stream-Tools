'use strict';
// Opens the broadcaster window, sends one local test pattern through the relay, and writes a screenshot.
// Needs a display. Does not contact Kick, Rumble, Twitch, X, YouTube, or any other network service.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const electron = require('electron');
const shot = process.env.BROADCASTER_SHOT || '/opt/cursor/artifacts/broadcaster-preview.png';
const usage = process.env.BROADCASTER_USAGE || '/opt/cursor/artifacts/broadcaster-usage.json';
fs.mkdirSync(path.dirname(shot), { recursive: true });
fs.mkdirSync(path.dirname(usage), { recursive: true });

const child = spawn(electron, [
  '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  path.join(__dirname, '..', 'desktop', 'broadcaster.js'),
], {
  stdio: 'inherit',
  env: { ...process.env, BROADCASTER_DEMO: '1', BROADCASTER_SHOT: shot, BROADCASTER_USAGE: usage },
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code == null ? 1 : code);
});
