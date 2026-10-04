'use strict';
// stream-alerts (multi-user). Entry point: loads .env, starts the app.
const path = require('path');
const { loadDotEnv } = require('./src/config');
loadDotEnv(path.join(__dirname, '.env'));
const { createApp } = require('./src/app');

let app;
try { app = createApp(); } catch (e) { console.error('startup failed:', e.message); process.exit(1); }
app.listen().then((addr) => {
  console.log(`stream-alerts listening on http://${addr.address}:${addr.port} (sign-up ${app.cfg.signupEnabled ? 'enabled' : 'disabled'})`);
  if (app.start) app.start();
}).catch((e) => { console.error('listen failed:', e.message); process.exit(1); });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { app.close().finally(() => process.exit(0)); });
}
