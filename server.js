'use strict';
// Off-Brand Stream Tools entry point.
//   cloud (default): multi-user, sign-up/login.        npm start
//   local:           single user, no login, 127.0.0.1. npm run start:local   (or APP_MODE=local / --local)
const path = require('path');
const { loadDotEnv } = require('./src/config');
loadDotEnv(path.join(__dirname, '.env'));
if (process.argv.includes('--local') && !process.env.APP_MODE) process.env.APP_MODE = 'local';
const { startServer } = require('./src');

const SHUTDOWN_TIMEOUT_MS = 10000;
let running = null;

startServer().then((s) => {
  running = s;
  const c = s.app.cfg;
  console.log(`Off-Brand Stream Tools (${c.mode} mode) listening on ${s.address.address}:${s.address.port}`);
  if (c.local) {
    console.log(`  Open:     ${s.url}/   (no login in local mode)`);
    console.log(`  Data dir: ${c.dataDir}`);
  } else {
    console.log(`  Sign-up ${c.signupEnabled ? 'enabled' : 'disabled'}; DB ${c.dbPath === ':memory:' ? 'in memory' : c.dbPath}; trust proxy ${c.trustProxy ? 'on' : 'off'}`);
  }
}).catch((e) => {
  console.error('startup failed:', e.code === 'EADDRINUSE' ? `port already in use (${e.message})` : e.message);
  process.exit(1);
});

// Graceful shutdown (Railway/Docker send SIGTERM): stop pollers, close overlays + HTTP server, close the DB.
let stopping = false;
function shutdown(sig) {
  if (stopping) return; stopping = true;
  console.log(`${sig} received, shutting down`);
  setTimeout(() => { console.error('shutdown timed out, exiting'); process.exit(1); }, SHUTDOWN_TIMEOUT_MS).unref();
  Promise.resolve(running && running.close()).then(() => { console.log('shutdown complete'); process.exit(0); }, (e) => { console.error('shutdown error:', e.message); process.exit(1); });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
