'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { validateVoiceCfg } = require('../src/voices');
test('media share settings: approval defaults on, checkbox off/on, blocklist kept', () => {
  assert.strictEqual(JSON.parse(validateVoiceCfg({}).value.voice_cfg).media_approval, 1);
  assert.strictEqual(JSON.parse(validateVoiceCfg({ media_approval: '0' }).value.voice_cfg).media_approval, 0);
  assert.strictEqual(JSON.parse(validateVoiceCfg({ media_approval: ['0', '1'] }).value.voice_cfg).media_approval, 1);
  assert.match(JSON.parse(validateVoiceCfg({ media_block: 'jumpscare, @BadChan' }).value.voice_cfg).media_block, /jumpscare/);
});
