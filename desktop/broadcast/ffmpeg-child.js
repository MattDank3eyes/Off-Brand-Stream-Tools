'use strict';
// ffmpeg children this app started for preview or a live send.
// A hung mjpeg_cuvid ignores SIGTERM and SIGINT and keeps the V4L2 device open.
// Stale children are stopped with SIGKILL.

const FIRST_FRAME_MS = 5000;
const children = new Set();

function own(child) {
  if (!child) return child;
  children.add(child);
  const drop = () => children.delete(child);
  child.once('exit', drop);
  child.once('error', drop);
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

function frameArrived(text) {
  return /(?:^|\n)frame=([1-9]\d*)/.test(String(text || ''));
}

module.exports = {
  FIRST_FRAME_MS, own, killOne, killOwned, killOwnedAndWait, aliveOwned, frameArrived,
};
