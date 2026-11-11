'use strict';
// Fixture account server for the desktop launch check. Not a production account.
const { startApp, Client } = require('../testlib/helpers');

(async () => {
  const app = await startApp();
  const made = await new Client(app.url).signup('caster', 'caster@example.com');
  if (made.status !== 303) {
    console.error('fixture signup failed');
    process.exit(1);
  }
  process.stdout.write(app.url + '\n');
  const stop = async () => { await app.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
})().catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1); });
