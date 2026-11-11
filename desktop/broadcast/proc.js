'use strict';
// Linux /proc sampler. Other platforms get available:false so callers can label the gap
// instead of inventing a CPU number. USER_HZ is 100 on every Linux we ship toward.
const fs = require('fs');

const USER_HZ = 100;

function readProc(pid) {
  if (process.platform !== 'linux') return { available: false, reason: 'procfs is Linux-only' };
  let stat, status;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch (e) {
    return { available: false, reason: e.code || 'unreadable' };
  }
  const cut = stat.lastIndexOf(')');
  if (cut < 0) return { available: false, reason: 'bad stat' };
  const rest = stat.slice(cut + 2).trim().split(/\s+/);
  // Fields after comm: utime is 14, stime is 15 (1-based, including pid and comm).
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const rssKb = Number((/^VmRSS:\s+(\d+)/m.exec(status) || [])[1]);
  const hwmKb = Number((/^VmHWM:\s+(\d+)/m.exec(status) || [])[1]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || !Number.isFinite(rssKb)) {
    return { available: false, reason: 'bad fields' };
  }
  return { available: true, cpuTicks: utime + stime, cpuSeconds: (utime + stime) / USER_HZ, rssKb, hwmKb };
}

function track(pid) {
  let maxHwmKb = 0;
  let last = readProc(pid);
  if (last.available && last.hwmKb > maxHwmKb) maxHwmKb = last.hwmKb;
  const timer = setInterval(() => {
    const s = readProc(pid);
    if (!s.available) return;
    last = s;
    if (s.hwmKb > maxHwmKb) maxHwmKb = s.hwmKb;
  }, 100);
  return {
    stop() {
      clearInterval(timer);
      const end = readProc(pid);
      if (end.available) {
        last = end;
        if (end.hwmKb > maxHwmKb) maxHwmKb = end.hwmKb;
      }
      return {
        available: !!(last && last.available),
        cpuSeconds: last && last.available ? last.cpuSeconds : null,
        hwmKb: maxHwmKb || null,
        rssKb: last && last.available ? last.rssKb : null,
      };
    },
  };
}

module.exports = { readProc, track, USER_HZ };
