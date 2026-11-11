'use strict';
// Local electron-updater check against a loopback feed. Not the production app.
const { app } = require('electron');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bad = process.argv.includes('--bad');
const body = Buffer.from('off-brand-update-fixture');
const actual = crypto.createHash('sha512').update(body).digest('base64');
const published = bad ? crypto.createHash('sha512').update('not-the-file').digest('base64') : actual;
let sawAuthorization = false;

const server = http.createServer((req, res) => {
  if (req.headers.authorization) sawAuthorization = true;
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname.endsWith('/latest-linux.yml')) {
    const yml = [
      'version: 0.2.6',
      'files:',
      '  - url: fixture.AppImage',
      `    sha512: ${published}`,
      `    size: ${body.length}`,
      'path: fixture.AppImage',
      `sha512: ${published}`,
      "releaseDate: '2026-11-09T00:00:00.000Z'",
      '',
    ].join('\n');
    res.writeHead(200, { 'Content-Type': 'text/yaml' });
    res.end(yml);
    return;
  }
  if (pathname.endsWith('/fixture.AppImage')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ob-upd-')));
app.disableHardwareAcceleration();

app.whenReady().then(() => {
  server.listen(0, '127.0.0.1', async () => {
    const port = server.address().port;
    const feed = `http://127.0.0.1:${port}/updates`;
    process.env.OFFBRAND_UPDATE_FEED = feed;
    fs.writeFileSync(path.join(app.getAppPath(), 'dev-app-update.yml'), `provider: generic\nurl: ${feed}\nupdaterCacheDirName: ob-update-fixture\n`);
    const updater = require('../desktop/updater');
    const result = await updater.check({ live: false, current: app.getVersion() });
    const line = JSON.stringify({
      action: result.action,
      next: result.next || '',
      message: result.message,
      authorization: sawAuthorization,
    });
    console.log('UPDATE_RESULT ' + line);
    server.close();
    const ok = !sawAuthorization && (bad ? result.action === 'rejected' : result.action === 'downloaded' && result.next === '9.9.9');
    app.exit(ok ? 0 : 1);
  });
}).catch((e) => {
  console.error(e);
  app.exit(1);
});
