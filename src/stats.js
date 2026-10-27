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

// Platform filter (dashboard + /stats): chat platforms filter tips/events by `platform`, payment providers by `source`.
// chat: null = every chat platform, a name = that platform, false = not a chat platform (no chat/viewer numbers).
const PLATFORM_FILTERS = {
  all: { label: 'All', tips: '', chat: null },
  antislave: { label: 'AntiSlave', tips: "platform = 'antislave'", chat: 'antislave' },
  kick: { label: 'Kick', tips: "platform = 'kick'", chat: 'kick' },
  rumble: { label: 'Rumble', tips: "platform = 'rumble'", chat: 'rumble' },
  tiktok: { label: 'TikTok', tips: "platform = 'tiktok'", chat: 'tiktok' },
  twitch: { label: 'Twitch', tips: "platform = 'twitch'", chat: 'twitch' },
  x: { label: 'X', tips: "platform = 'x'", chat: 'x' },
  youtube: { label: 'YouTube', tips: "platform = 'youtube'", chat: 'youtube' },
  stripe: { label: 'Stripe', tips: "source = 'stripe'", chat: false },
  paypal: { label: 'PayPal', tips: "source = 'paypal'", chat: false },
};
const PERIODS = { day: 'Today', week: 'This week', month: 'This month', all: 'All time' };
const pickPlatform = (p) => (Object.prototype.hasOwnProperty.call(PLATFORM_FILTERS, p) ? p : 'all');
const pickPeriod = (p) => (Object.prototype.hasOwnProperty.call(PERIODS, p) ? p : 'day');
const cleanTz = (tz) => (Number.isInteger(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0);
const HOUR = 3600e3;

// Chat messages + peak live viewers from chat_stats (hour buckets; the hour containing `start` is included).
function chatSlice(db, userId, chatPlatform, start, now) {
  if (chatPlatform === false) return null;
  let rows = [];
  try {
    rows = db.prepare(`SELECT platform, SUM(messages) AS m, MAX(peak_viewers) AS p FROM chat_stats WHERE user_id = ? AND hour >= ? AND hour <= ?
      ${chatPlatform ? 'AND platform = ?' : ''} GROUP BY platform`).all(...[userId, Math.floor(start / HOUR), Math.floor(now / HOUR)].concat(chatPlatform ? [chatPlatform] : []));
  } catch { rows = []; }    // chat subsystem not installed (table missing)
  const out = { messages: 0, peakViewers: 0, byPlatform: {} };
  for (const r of rows) { out.messages += r.m || 0; out.byPlatform[r.platform] = { messages: r.m || 0, peakViewers: r.p || 0 }; }
  // peak = highest hourly sum of the per-platform peaks (all platforms live at once), or that platform's own peak
  try {
    const pk = db.prepare(`SELECT MAX(t) AS p FROM (SELECT SUM(peak_viewers) AS t FROM chat_stats WHERE user_id = ? AND hour >= ? AND hour <= ?
      ${chatPlatform ? 'AND platform = ?' : ''} GROUP BY hour)`).get(...[userId, Math.floor(start / HOUR), Math.floor(now / HOUR)].concat(chatPlatform ? [chatPlatform] : []));
    out.peakViewers = (pk && pk.p) || 0;
  } catch { /* table missing */ }
  return out;
}

function computeStats(store, userId, { now = Date.now(), tz = 0, days = 30, platform = 'all' } = {}) {
  const db = store.db;
  const tzMin = cleanTz(tz);
  const pf = pickPlatform(platform); const F = PLATFORM_FILTERS[pf];
  const AND = F.tips ? ` AND ${F.tips}` : '';
  const starts = periodStarts(now, tzMin);
  const RS = require('./stats-reset'); const rs = (store.getProfile(userId) || {}).stats_reset;
  const base = (name, cat) => Math.max(starts[name], RS.since(rs, name, cat, { now, dayStart: starts.day }));   // "Reset stats" baselines
  const bySourceQ = db.prepare(`SELECT source, currency, COUNT(*) AS n, SUM(amount) AS total FROM tips
    WHERE user_id = ? AND is_test = 0 AND amount > 0 AND ts >= ? AND ts <= ?${AND} GROUP BY source, currency`);
  const periods = {};
  for (const [name, start] of Object.entries(starts)) {
    const p = { since: base(name, 'tips') || null, count: 0, totals: {}, bySource: {} };
    for (const row of bySourceQ.all(userId, base(name, 'tips'), now)) {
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
    WHERE user_id = ? AND is_test = 0 AND event_type IN ('follow','sub','gift_sub','kicks') AND ts >= ? AND ts <= ?${AND} GROUP BY event_type`);
  for (const [name, start] of Object.entries(starts)) {
    const e = { follow: 0, sub: 0, gift_sub: 0, kicks: 0 };
    for (const row of evQ.all(userId, base(name, 'counters'), now)) e[row.event_type] = row.event_type === 'gift_sub' || row.event_type === 'kicks' ? row.q : row.n;
    periods[name].events = e;
    periods[name].rants = (periods[name].bySource.rant || {}).count || 0;
    periods[name].chat = chatSlice(db, userId, F.chat, start, now);
  }
  const all = periods.all;
  const perCurrency = db.prepare(`SELECT currency, COUNT(*) AS n, SUM(amount) AS total, MAX(amount) AS max FROM tips
    WHERE user_id = ? AND is_test = 0 AND amount > 0${AND} GROUP BY currency ORDER BY n DESC`).all(userId);
  const currency = perCurrency.length ? perCurrency[0].currency : 'USD';   // primary currency = most used
  const average = {}, largest = {};
  for (const c of perCurrency) { average[c.currency] = r2(c.total / c.n); largest[c.currency] = r2(c.max); }
  const topDonors = pf === 'all' ? store.topSupporters(userId, 10)
    : db.prepare(`SELECT MIN(donor) AS donor, currency, COUNT(*) AS count, ROUND(SUM(amount), 2) AS total FROM tips
      WHERE user_id = ? AND is_test = 0 AND amount > 0 AND lower(donor) != 'anonymous' AND ts >= ?${AND} GROUP BY lower(donor), currency ORDER BY total DESC, count DESC LIMIT 10`).all(userId, base('all', 'top'));

  // daily series (primary currency) for the last `days` local days, oldest first, zero-filled
  const first = starts.day - (days - 1) * DAY;
  const rows = db.prepare(`SELECT CAST((ts + ?) / ${DAY} AS INTEGER) AS d, COUNT(*) AS n, SUM(amount) AS total FROM tips
    WHERE user_id = ? AND is_test = 0 AND amount > 0 AND currency = ? AND ts >= ? AND ts <= ?${AND} GROUP BY d`).all(tzMin * 60e3, userId, currency, first, now);
  const map = new Map(rows.map((r) => [r.d, r]));
  const daily = [];
  for (let i = 0; i < days; i++) {
    const t = first + i * DAY; const d = Math.floor((t + tzMin * 60e3) / DAY);
    const r = map.get(d);
    daily.push({ date: new Date(d * DAY).toISOString().slice(0, 10), count: r ? r.n : 0, total: r ? r2(r.total) : 0 });
  }
  // platform service fees on Stripe Connect tips (covered = paid by the tipper on top of the tip)
  const fees = db.prepare(`SELECT currency, COUNT(*) AS n, ROUND(SUM(fee), 2) AS total, ROUND(SUM(CASE WHEN fee_covered = 1 THEN fee ELSE 0 END), 2) AS covered FROM tips
    WHERE user_id = ? AND is_test = 0 AND fee > 0${AND} GROUP BY currency`).all(userId);
  const recentFees = db.prepare(`SELECT ts, donor, amount, currency, fee, fee_covered FROM tips WHERE user_id = ? AND is_test = 0 AND fee > 0${AND} ORDER BY id DESC LIMIT 10`).all(userId);
  return { generatedAt: now, tz: tzMin, platform: pf, currency, periods, count: all.count, average, largest, topDonors, daily, fees, recentFees };
}

// Dashboard summary for one platform filter and one period, plus (for "All") a per-platform breakdown of the same
// period. `live` = current viewer counts from the chat subsystem ({ total, platforms: { rumble: { count, live } } }).
function dashboardStats(store, userId, { now = Date.now(), tz = 0, platform = 'all', period = 'day', live = null } = {}) {
  const db = store.db;
  const pf = pickPlatform(platform); const per = pickPeriod(period);
  const st = periodStarts(now, cleanTz(tz)); const start = st[per];
  const RS = require('./stats-reset'); const rs = (store.getProfile(userId) || {}).stats_reset;
  const tStart = Math.max(start, RS.since(rs, per, 'tips', { now, dayStart: st.day })), eStart = Math.max(start, RS.since(rs, per, 'counters', { now, dayStart: st.day }));
  function slice(key) {
    const F = PLATFORM_FILTERS[key]; const AND = F.tips ? ` AND ${F.tips}` : '';
    const tips = { count: 0, totals: {} };
    for (const r of db.prepare(`SELECT currency, COUNT(*) AS n, SUM(amount) AS total FROM tips WHERE user_id = ? AND is_test = 0 AND amount > 0 AND ts >= ? AND ts <= ?${AND} GROUP BY currency`).all(userId, tStart, now)) {
      tips.count += r.n; tips.totals[r.currency] = r2(r.total);
    }
    const ev = { follow: 0, sub: 0, gift_sub: 0, kicks: 0, rant: 0 };
    for (const r of db.prepare(`SELECT event_type, COUNT(*) AS n, SUM(CASE WHEN qty > 0 THEN qty ELSE 1 END) AS q FROM tips
      WHERE user_id = ? AND is_test = 0 AND event_type IN ('follow','sub','gift_sub','kicks','rant') AND ts >= ? AND ts <= ?${AND} GROUP BY event_type`).all(userId, eStart, now)) {
      ev[r.event_type] = r.event_type === 'gift_sub' || r.event_type === 'kicks' ? r.q : r.n;
    }
    const chat = chatSlice(db, userId, F.chat, start, now);
    let viewers = null;
    if (F.chat !== false && live) {
      const ps = live.platforms || {};
      viewers = F.chat ? (ps[F.chat] && ps[F.chat].live ? ps[F.chat].count : 0) : (live.total || 0);
    }
    return { key, label: F.label, tips, events: ev, chat, viewers };
  }
  const main = slice(pf);
  const breakdown = pf === 'all' ? Object.keys(PLATFORM_FILTERS).filter((k) => k !== 'all').map(slice) : null;
  return { generatedAt: now, platform: pf, period: per, periodLabel: PERIODS[per], since: tStart || null, ...main, breakdown };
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

module.exports = { computeStats, dashboardStats, periodStarts, svgChart, PLATFORM_FILTERS, PERIODS };
