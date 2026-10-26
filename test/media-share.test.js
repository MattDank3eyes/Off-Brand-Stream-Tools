'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { validateVoiceCfg } = require('../src/voices');
test('media share settings: approval defaults on, checkbox off/on, blocklist kept', () => {
  assert.strictEqual(validateVoiceCfg({}).value.media_approval, 1);
  assert.strictEqual(validateVoiceCfg({ media_approval: '0' }).value.media_approval, 0);
  assert.strictEqual(validateVoiceCfg({ media_approval: ['0', '1'] }).value.media_approval, 1);
  assert.match(validateVoiceCfg({ media_block: 'jumpscare, @BadChan' }).value.media_block, /jumpscare/);
});
