'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { mirrorProgram } = require('../desktop/broadcast/program-mirror');

test('the dashboard program view matches the program frame and opens no capture', () => {
  const page = fs.readFileSync(path.join(__dirname, '../public/static/program.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../src/views.js'), 'utf8');
  assert.doesNotMatch(page, /watchPreview/);
  assert.doesNotMatch(page, /Add source/);
  assert.match(page, /frame\.program/);
  assert.match(page, /Not live/);
  assert.match(html, /id="program-empty">Not live/);
  assert.doesNotMatch(html, /id="prog-scenes"/);
  const camera = Buffer.from('camera');
  const program = Buffer.from('program');
  const idle = mirrorProgram({ live: false, programFrame: program });
  assert.equal(idle.state, 'not-live');
  assert.equal(idle.frame, null);
  assert.equal(idle.opensCapture, false);
  const live = mirrorProgram({ live: true, programFrame: program });
  assert.equal(live.frame, program);
  assert.notEqual(live.frame, camera);
  assert.equal(live.opensCapture, false);
});
