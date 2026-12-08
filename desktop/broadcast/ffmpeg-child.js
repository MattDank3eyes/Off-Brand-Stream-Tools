'use strict';
const fs = require('fs');
// ffmpeg children this app started for preview or a live send.
// A hung mjpeg_cuvid ignores SIGTERM and SIGINT and keeps the V4L2 device open.
// Stale children are stopped with SIGKILL.

const { reportAppError } = require('./error-bus');
const FIRST_FRAME_MS = 5000;
const children = new Set();

function own(child) {
  if (!child) return child;
  children.add(child);
  const drop = () => children.delete(child);
  child.once('exit', (code, signal) => {
    drop();
    if (code && signal !== 'SIGKILL') {
      reportAppError({ source: 'ffmpeg', message: `ffmpeg exited ${code}`, stack: signal ? String(signal) : '' });
    }
  });
  child.once('error', (error) => {
    drop();
    reportAppError({ source: 'child', message: error && error.message ? error.message : 'child process error', stack: error && error.stack });
  });
  return child;
}

function killOne(child) {
  if (!child || child.exitCode != null || child.signalCode) return;
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  // A grandchild can keep stderr open after the parent dies. Drop the pipes
  // so the close event is not stuck behind that process.
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try { if (stream) stream.destroy(); } catch { /* already closed */ }
  }
}

function killOwned() {
  for (const child of [...children]) killOne(child);
}

function aliveOwned() {
  return [...children].filter((child) => child.exitCode == null && !child.signalCode);
}

function killOwnedAndWait(ms = 1000) {
  killOwned();
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const alive = aliveOwned();
      if (!alive.length || Date.now() - start >= ms) resolve(alive.length);
      else setTimeout(tick, 20);
    };
    tick();
  });
}

function readProcList(root = '/proc') {
  const rows = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { return rows; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let status = '';
    let cmd = '';
    try { status = fs.readFileSync(`${root}/${name}/status`, 'utf8'); } catch { continue; }
    try { cmd = fs.readFileSync(`${root}/${name}/cmdline`).toString().replace(/\0/g, ' '); } catch { cmd = ''; }
    const ppid = Number((status.match(/^PPid:\s+(\d+)/m) || [])[1]);
    rows.push({ pid: Number(name), ppid, cmd });
  }
  return rows;
}

function killDescendantFfmpeg(rootPid = process.pid, rows) {
  killOwned();
  const list = rows || readProcList();
  const children = new Map();
  for (const row of list) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const doomed = [];
  const walk = (pid) => {
    for (const row of children.get(pid) || []) {
      if (/(^|\/|\s)ffmpeg(\s|$)/.test(row.cmd)) doomed.push(row.pid);
      walk(row.pid);
    }
  };
  walk(rootPid);
  for (const pid of doomed) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  return doomed;
}

function killOtherAlphas(selfPid, myAlpha, rows) {
  const list = rows || readProcList();
  const killed = [];
  for (const row of list) {
    if (!row || row.pid === selfPid) continue;
    const found = /broadcaster-alpha-(\d+\.\d+\.\d+)/.exec(row.cmd || '');
    if (!found || found[1] === myAlpha) continue;
    killDescendantFfmpeg(row.pid, list);
    try { process.kill(row.pid, 'SIGKILL'); killed.push(row.pid); } catch { /* already gone */ }
  }
  return killed;
}

function frameArrived(text) {
  return /(?:^|\n)frame=([1-9]\d*)/.test(String(text || ''));
}

module.exports = {
  FIRST_FRAME_MS, own, killOne, killOwned, killOwnedAndWait, aliveOwned, frameArrived,
  readProcList, killDescendantFfmpeg, killOtherAlphas,
};
