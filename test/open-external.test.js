'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { browserEnv, openInBrowser } = require('../desktop/open-external');

test('browser env drops the AppImage library path', () => {
  const env = browserEnv({
    PATH: '/usr/bin',
    HOME: '/home/matt',
    APPDIR: '/tmp/squashfs',
    APPIMAGE: '/home/matt/app.AppImage',
    LD_LIBRARY_PATH: '/tmp/squashfs/usr/lib',
    XDG_DATA_DIRS: '/tmp/squashfs/usr/share:/usr/share',
    DISPLAY: ':0',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/matt');
  assert.equal(env.DISPLAY, ':0');
  assert.equal(env.LD_LIBRARY_PATH, undefined);
  assert.equal(env.APPDIR, undefined);
  assert.equal(env.APPIMAGE, undefined);
  assert.equal(env.XDG_DATA_DIRS, '/usr/share');
});

test('linux opens the url with xdg-open and a clean environment', async () => {
  const lines = [];
  const log = { info: (line) => lines.push(line), warn: (line) => lines.push(line) };
  let seen;
  const result = await openInBrowser('https://offbrandstreamertools.stream/login', {
    platform: 'linux',
    env: { PATH: '/usr/bin', LD_LIBRARY_PATH: '/tmp/squashfs/lib', APPIMAGE: '/tmp/app.AppImage' },
    log,
    spawn(cmd, args, opts) {
      seen = { cmd, args, env: opts.env };
      const child = new (require('events').EventEmitter)();
      child.unref = () => {};
      process.nextTick(() => child.emit('spawn'));
      return child;
    },
    shellOpen: async () => { throw new Error('shell should not run after xdg-open'); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'xdg-open');
  assert.equal(seen.cmd, 'xdg-open');
  assert.deepEqual(seen.args, ['https://offbrandstreamertools.stream/login']);
  assert.equal(seen.env.LD_LIBRARY_PATH, undefined);
  assert.match(lines.join('\n'), /openExternal start/);
  assert.match(lines.join('\n'), /xdg-open spawned/);
});
