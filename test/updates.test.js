'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkForUpdate, newerAlpha, compareVersions, RELEASES_PAGE, ALPHA_VERSION } = require('../desktop/updates');
const { chooseProfileName } = require('../desktop/util');

test('a newer broadcaster alpha is reported and older or unrelated tags are not', () => {
  assert.strictEqual(compareVersions('0.2.1', '0.2.0') > 0, true);
  assert.strictEqual(compareVersions('0.2.1', '0.2.1'), 0);
  const releases = [
    { tag_name: 'v0.1.4', prerelease: false },
    { tag_name: 'broadcaster-alpha-0.2.0', prerelease: true },
    { tag_name: 'broadcaster-alpha-0.2.1', prerelease: true },
    { tag_name: 'broadcaster-alpha-0.9.0', draft: true, prerelease: true },
  ];
  assert.strictEqual(newerAlpha(releases, '0.2.0').version, '0.2.1');
  assert.strictEqual(newerAlpha(releases, '0.2.1'), null);
});

test('a live send does not contact the network, and a private repo stays a manual download', async () => {
  let called = false;
  const waiting = await checkForUpdate({ live: true, fetchImpl: async () => { called = true; } });
  assert.strictEqual(called, false);
  assert.strictEqual(waiting.action, 'wait');
  assert.match(waiting.message, /will not replace or restart/);

  let headers;
  const denied = await checkForUpdate({
    fetchImpl: async (url, opts) => {
      headers = opts.headers;
      assert.strictEqual(String(url).includes('access_token'), false);
      assert.ok(!opts.headers.Authorization);
      return { status: 404, json: async () => ({}) };
    },
  });
  assert.strictEqual(denied.action, 'manual');
  assert.strictEqual(denied.page, RELEASES_PAGE);
  assert.match(denied.message, /does not install/);
  assert.strictEqual(headers.Authorization, undefined);
  assert.strictEqual(denied.current, ALPHA_VERSION);
});

test('0.2.0 and this build share the profile folder and do not use an OffBrandStreamTools directory', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-profile-'));
  const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-legacy-'));
  fs.mkdirSync(path.join(legacy, 'Stream Alerts', 'data'), { recursive: true });
  assert.strictEqual(chooseProfileName(empty, 'Off-Brand Stream Tools'), 'Off-Brand Stream Tools');
  assert.strictEqual(chooseProfileName(legacy, 'Off-Brand Stream Tools'), 'Stream Alerts');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.strictEqual(pkg.build.productName, 'Off-Brand Stream Tools');
  assert.strictEqual(pkg.build.appId, 'com.mattdank3eyes.streamalerts');
});
