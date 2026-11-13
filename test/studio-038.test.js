'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { isSeededSource, userSources, ensureElements } = require('../desktop/scene-edit');

test('a new scene keeps only sources the streamer added', () => {
  const seeded = [
    { id: 'program', kind: 'program', name: 'Capture card', x: 0, y: 0, w: 1920, h: 1080, crop: { l: 0, t: 0, r: 0, b: 0 } },
    { id: 'face', kind: 'face', name: 'Face camera', x: 1416, y: 786, w: 480, h: 270, crop: { l: 0, t: 0, r: 0, b: 0 } },
    { id: 't', kind: 'text', name: 'Text', text: 'Text', x: 80, y: 80, w: 480, h: 120 },
  ];
  assert.deepStrictEqual(userSources(seeded), []);
  assert.strictEqual(ensureElements('s1', seeded, { seed: false }).length, 0);
  const mine = { id: 'mine', kind: 'text', name: 'Lower third', text: 'Hello', x: 20, y: 20, w: 400, h: 80, userAdded: true };
  assert.strictEqual(isSeededSource(mine), false);
  assert.strictEqual(userSources([mine, ...seeded]).length, 1);
  const moved = { id: 't2', kind: 'text', name: 'Text', text: 'Text', x: 200, y: 80, w: 480, h: 120 };
  assert.strictEqual(isSeededSource(moved), false);
});

test('a screen preview is not allowed to fall through to the camera', () => {
  const src = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster.js'), 'utf8');
  assert.match(src, /Choose a source first/);
  assert.match(src, /watchDecision/);
  assert.match(src, /stopOneFeed/);
  assert.match(src, /reused: true/);
  assert.doesNotMatch(src, /kept: previewPump\.kind/);
  assert.doesNotMatch(src, /body\.source === 'camera' \? 'camera' : 'capture'/);
  const page = fs.readFileSync(path.join(__dirname, '../desktop/broadcaster-renderer.js'), 'utf8');
  assert.doesNotMatch(page, /if \(!state\.faceDevice && cams\.length\) state\.faceDevice = cams\[0\]\.path/);
  assert.match(page, /openSourceProperties/);
  assert.match(page, /Select a source first/);
});

test('platform login is bound once and a saved Kick account is shown as connected', () => {
  const connect = fs.readFileSync(path.join(__dirname, '../public/static/desktop-connect.js'), 'utf8');
  assert.match(connect, /dataset\.bound/);
  const settings = fs.readFileSync(path.join(__dirname, '../src/views.js'), 'utf8');
  assert.doesNotMatch(settings, /scripts: \[[^\]]*desktop-connect\.js/);
  const cards = fs.readFileSync(path.join(__dirname, '../src/chat/views.js'), 'utf8');
  assert.match(cards, /local && k\.account/);
  assert.match(cards, /Connected as/);
  const twitch = fs.readFileSync(path.join(__dirname, '../src/twitch-auth.js'), 'utf8');
  assert.match(twitch, /r\.access_token/);
  assert.match(twitch, /j\.needs_reauth === true/);
});
