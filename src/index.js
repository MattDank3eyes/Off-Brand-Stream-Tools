'use strict';
// Embeddable entry point (UI-independent). A desktop wrapper (e.g. Electron main process) can do:
//   const { startServer } = require('off-brand-stream-tools/src');
//   const s = await startServer({ mode: 'local', dataDir: app.getPath('userData'), port: 0 });
//   win.loadURL(s.url); ... await s.close();
// Overrides take precedence over environment variables (see README "Configuration").
const { createApp } = require('./app');

async function startServer(overrides = {}, env = process.env) {
  const { port, host, ...rest } = overrides;
  const app = createApp(rest, env);
  const addr = await app.listen(port !== undefined ? port : app.cfg.port, app.cfg.local ? '127.0.0.1' : (host || app.cfg.host));
  app.start();
  const shownHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
  return { app, url: `http://${shownHost.includes(':') ? `[${shownHost}]` : shownHost}:${addr.port}`, address: addr, close: () => app.close() };
}

module.exports = { createApp, startServer };
