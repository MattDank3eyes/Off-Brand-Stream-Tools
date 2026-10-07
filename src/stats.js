'use strict';
// Tip statistics from the `tips` table (full history; test tips and zero-amount events excluded from money totals;
// follows / subs / gifted subs / KICKs are counted separately in periods[*].events).
// Period boundaries are calendar day / ISO week (Monday) / month in the viewer's UTC offset (`tz`, minutes east of UTC).
const DAY = 864e5;
const r2 = (n) => Math.round(n * 100) / 100;

function periodStarts(now, tzMin) {
  const off = tzMin * 60e3;
  const local = new Date(now + off);                       // fields read with getUTC* = viewer's wall clock
  const dayStart = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - off;
  const dow = (local.getUTCDay() + 6) % 7;                 // Monday = 0
  return { day: dayStart, week: dayStart - dow * DAY, month: Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - off, all: 0 };
}

function computeStats(store, userId, { now = Date.now(), tz = 0, days = 30 } = {}) {
  const db = store.db;
  const tzMin = Number.isInteger(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0;
  const starts = periodStarts(now, tzMin);
  const bySourceQ = db.prepare(`SELECT source, currency, COUNT(*) AS n, SUM(amount) AS total FROM tips
    WHERE user_id = ? AND is_test = 0 AND amount > 0 AND ts >= ? AND ts <= ? GROUP BY source, currency`);
  const periods = {};
  for (const [name, start] of Object.entries(starts)) {
    const p = { since: start || null, count: 0, totals: {}, bySource: {} };
    for (const row of bySourceQ.all(userId, start, now)) {
      p.count += row.n;
      p.totals[row.currency] = r2((p.totals[row.currency] || 0) + row.total);
      const s = p.bySource[row.source] || (p.bySource[row.source] = { count: 0, totals: {} });
      s.count += row.n; s.totals[row.currency] = r2((s.totals[row.currency] || 0) + row.total);
    }
    periods[name] = p;
  }
  // community events (Kick follows / subs / gifted subs / KICKs; no money value): counts per period.
  // follow + sub = number of events; gift_sub = subs gifted; kicks = KICKs sent (qty).
  const evQ = db.prepare(`SELECT event_type, COUNT(*) AS n, SUM(CASE WHEN qty > 0 THEN qty ELSE 1 END) AS q FROM tips
    WHERE user_id = ? AND is_test = 0 AND event_type IN ('follow','sub','gift_sub','kicks') AND ts >= ? AND ts <= ? GROUP BY event_type`);
  for (const [name, start] of Object.entries(starts)) {
    const e = { follow: 0, sub: 0, gift_sub: 0, kicks: 0 };
    for (const row of evQ.all(userId, start, now)) e[row.event_type] = row.event_type === 'gift_sub' || row.event_type === 'kicks' ? row.q : row.n;
    periods[name].events = e;
  }
  const all = periods.all;
  const perCurrency = db.prepare(`SELECT currency, COUNT(*) AS n, SUM(amount) AS total, MAX(amount) AS max FROM tips
    WHERE user_id = ? AND is_test = 0 AND amount > 0 GROUP BY currency ORDER BY n DESC`).all(userId);
  const currency = perCurrency.length ? perCurrency[0].currency : 'USD';   // primary currency = most used
  const average = {}, largest = {};
  for (const c of perCurrency) { average[c.currency] = r2(c.total / c.n); largest[c.currency] = r2(c.max); }
  const topDonors = store.topSupporters(userId, 10);

  // daily series (primary currency) for the last `days` local days, oldest first, zero-filled
  const first = starts.day - (days - 1) * DAY;
  const rows = db.prepare(`SELECT CAST((ts + ?) / ${DAY} AS INTEGER) AS d, COUNT(*) AS n, SUM(amount) AS total FROM tips
    WHERE user_id = ? AND is_test = 0 AND amount > 0 AND currency = ? AND ts >= ? AND ts <= ? GROUP BY d`).all(tzMin * 60e3, userId, currency, first, now);
  const map = new Map(rows.map((r) => [r.d, r]));
  const daily = [];
  for (let i = 0; i < days; i++) {
    const t = first + i * DAY; const d = Math.floor((t + tzMin * 60e3) / DAY);
    const r = map.get(d);
    daily.push({ date: new Date(d * DAY).toISOString().slice(0, 10), count: r ? r.n : 0, total: r ? r2(r.total) : 0 });
  }
  return { generatedAt: now, tz: tzMin, currency, periods, count: all.count, average, largest, topDonors, daily };
}

// Inline SVG bar chart (no library). Presentation attributes only, so the strict CSP (no inline styles) holds.
function svgChart(daily, currency, esc) {
  const W = 640, H = 220, padL = 44, padB = 28, padT = 12, n = daily.length || 1;
  const max = Math.max(1, ...daily.map((d) => d.total));
  const bw = (W - padL - 8) / n;
  const y = (v) => padT + (H - padT - padB) * (1 - v / max);
  const bars = daily.map((d, i) => {
    const x = padL + i * bw + 1, top = y(d.total), h = H - padB - top;
    return `<rect class="bar" x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}"><title>${esc(d.date)}: ${d.total.toFixed(2)} ${esc(currency)} (${d.count} tip${d.count === 1 ? '' : 's'})</title></rect>`;
  }).join('');
  const ticks = [0, 0.5, 1].map((f) => `<text class="axis" x="${padL - 6}" y="${(y(max * f) + 4).toFixed(1)}" text-anchor="end">${(max * f).toFixed(max * f >= 100 ? 0 : 2)}</text><line class="grid" x1="${padL}" x2="${W - 4}" y1="${y(max * f).toFixed(1)}" y2="${y(max * f).toFixed(1)}"/>`).join('');
  const labels = daily.map((d, i) => (i % Math.ceil(n / 6) === 0 || i === n - 1)
    ? `<text class="axis" x="${(padL + i * bw + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(d.date.slice(5))}</text>` : '').join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily tip totals, last ${n} days, ${esc(currency)}" xmlns="http://www.w3.org/2000/svg">${ticks}${bars}${labels}</svg>`;
}

module.exports = { computeStats, periodStarts, svgChart };
