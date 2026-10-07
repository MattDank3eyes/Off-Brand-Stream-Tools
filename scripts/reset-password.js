#!/usr/bin/env node
'use strict';
// Owner tool (there is no password-reset email yet). Run on the server with the same env as the app:
//   node scripts/reset-password.js <username-or-email>        (prompts for the new password)
// Sets a new password and logs the account out everywhere.
const path = require('path');
const readline = require('readline');
const { loadDotEnv, loadConfig } = require('../src/config');
loadDotEnv(path.join(__dirname, '..', '.env'));
const { openStore } = require('../src/store');
const { hashPassword } = require('../src/crypto');

const ident = process.argv[2];
if (!ident) { console.error('usage: node scripts/reset-password.js <username-or-email>'); process.exit(2); }
const cfg = loadConfig();
const store = openStore(cfg.dbPath);
const user = store.findUserByLogin(ident);
if (!user) { console.error('no such user'); process.exit(1); }
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl._writeToOutput = function (s) { if (!this.muted) this.output.write(s); };
rl.question(`New password for ${user.username}: `, async (pw) => {
  rl.close(); process.stdout.write('\n');
  if (pw.length < 10 || pw.length > 200) { console.error('password must be 10-200 characters'); process.exit(1); }
  store.setPasswordHash(user.id, await hashPassword(pw, cfg.scrypt));
  store.close();
  console.log('password updated; all sessions of this user were logged out');
});
rl.muted = true;
