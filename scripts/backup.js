#!/usr/bin/env node
'use strict';
// SQLite backup (safe while the app is running: SQLite online backup API, consistent snapshot even in WAL mode).
//   npm run backup                         -> DATA_DIR/backups/stream-alerts-<UTC timestamp>.db, keeps the newest 14
//   npm run backup -- --out /mnt/b/x.db    -> explicit file
//   npm run backup -- --keep 30 --media    -> keep 30, also copy DATA_DIR/media (uploaded sounds/images)
// Same env as the app (.env, DATA_DIR / DB_PATH, APP_MODE). Restore: stop the app, copy the .db back to DB_PATH
// (delete any stale -wal/-shm files next to it), start the app. Stored secrets stay encrypted in the backup and need
// the SAME APP_SECRET to be read (local mode: DATA_DIR/app-secret) - keep that safe separately, never next to it.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { loadDotEnv, loadConfig } = require('../src/config');

async function backup({ dbPath, dataDir, out, keep = 14, media = false, log = console.log } = {}) {
  if (!fs.existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const dir = out ? path.dirname(path.resolve(out)) : path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = out ? path.resolve(out) : path.join(dir, `stream-alerts-${stamp}.db`);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { await db.backup(file); } finally { db.close(); }
  fs.chmodSync(file, 0o600);
  const check = new Database(file, { readonly: true });
  const ok = check.pragma('integrity_check', { simple: true });
  const users = check.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  check.close();
  if (ok !== 'ok') throw new Error('integrity check failed on the backup: ' + ok);
  log(`backup written: ${file} (${fs.statSync(file).size} bytes, ${users} user(s), integrity ok)`);
  if (media) {
    const src = path.join(dataDir, 'media');
    if (fs.existsSync(src)) { const dst = file.replace(/\.db$/, '') + '-media'; fs.cpSync(src, dst, { recursive: true }); log(`media copied: ${dst}`); }
  }
  if (!out && keep > 0) {
    const old = fs.readdirSync(dir).filter((f) => /^stream-alerts-\d{8}-\d{6}\.db$/.test(f)).sort().reverse().slice(keep);
    for (const f of old) {
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, f.replace(/\.db$/, '-media')), { recursive: true, force: true });
      log(`pruned old backup: ${f}`);
    }
  }
  return file;
}

module.exports = { backup };

if (require.main === module) {
  loadDotEnv(path.join(__dirname, '..', '.env'));
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  const cfg = loadConfig(process.env, process.argv.includes('--local') ? { mode: 'local' } : {});
  backup({ dbPath: cfg.dbPath, dataDir: cfg.dataDir, out: arg('--out'), keep: Number(arg('--keep') || process.env.BACKUP_KEEP || 14), media: process.argv.includes('--media') })
    .catch((e) => { console.error('backup failed:', e.message); process.exit(1); });
}
