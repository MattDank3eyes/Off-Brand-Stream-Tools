'use strict';
// Statistics page (server-rendered; chart is inline SVG from src/stats.js).
const { esc, layout } = require('./views');
const money = (a, c) => `${Number(a).toFixed(2)} ${esc(c)}`;

// ---------------- statistics ----------------
function statsPage({ user, csrf, stats, chart, reset = '', flash = null }) {
  const tot = (t) => (Object.keys(t).length ? Object.entries(t).map(([c, v]) => money(v, c)).join(' + ') : '0.00');
  const names = { day: 'Today', week: 'This week', month: 'This month', all: 'All time' };
  const cards = Object.entries(names).map(([k, label]) => {
    const p = stats.periods[k];
    const src = Object.entries(p.bySource).sort((a, b) => b[1].count - a[1].count);
    const e = p.events || {};
    const community = [[e.follow, 'follow', 'follows'], [e.sub, 'sub', 'subs'], [e.gift_sub, 'gifted sub', 'gifted subs'], [e.kicks, 'KICK', 'KICKs']]
      .filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`).join(' &middot; ');
    return `<div class="card stat"><h3>${label}</h3><div class="big">${tot(p.totals)}</div><div class="muted">${p.count} tip${p.count === 1 ? '' : 's'}</div>${community ? `<div class="muted community">${community}</div>` : ''}
${src.length ? `<ul class="bysource">${src.map(([s, v]) => `<li><span>${esc(s)}</span><span>${tot(v.totals)} (${v.count})</span></li>`).join('')}</ul>` : ''}</div>`;
  }).join('');
  const { PLATFORM_FILTERS } = require('./stats');
  const filter = `<nav class="pfilter" aria-label="Platform filter">${Object.entries(PLATFORM_FILTERS).map(([k, f]) =>
    `<a href="/stats?platform=${k}&amp;tz=${stats.tz}"${k === stats.platform ? ' aria-current="page" class="on"' : ''}>${esc(f.label)}</a>`).join('')}</nav>`;
  let body = `<section class="card"><h1>Tip statistics${stats.platform !== 'all' ? ` &middot; ${esc(PLATFORM_FILTERS[stats.platform].label)}` : ''}</h1>${filter}
<p class="muted">Test tips and zero-amount events are not in the money totals; follows, subs, gifted subs and Kick KICKs are counted separately (KICKs have no documented money value). Day/week/month use your browser's time zone (UTC${stats.tz >= 0 ? '+' : '-'}${Math.floor(Math.abs(stats.tz) / 60)}${Math.abs(stats.tz) % 60 ? ':' + String(Math.abs(stats.tz) % 60).padStart(2, '0') : ''}). JSON: <a href="/api/stats?tz=${stats.tz}&amp;platform=${esc(stats.platform)}">/api/stats</a></p></section>
<section class="grid stats">${cards}</section>
<section class="card"><h2>Last 30 days (${esc(stats.currency)})</h2>${chart}</section>
<section class="grid"><div class="card"><h2>Average tip</h2><div class="big">${tot(stats.average)}</div><div class="muted">Largest: ${tot(stats.largest)}</div></div>
<div class="card"><h2>Top donors</h2>${stats.topDonors.length ? `<ol class="top">${stats.topDonors.map((d) => `<li>${esc(d.donor)} <span class="muted">${money(d.total, d.currency)} &middot; ${d.count}</span></li>`).join('')}</ol>` : '<p class="muted">No tips yet.</p>'}</div></section>`;
  const fees = stats.fees || [];
  const feeHtml = `<section class="card" id="fees"><h2>Service fees</h2>
<p class="muted">Card tips through Connect with Stripe carry a small platform service fee. When the tipper covers it, you receive the full tip.</p>
${fees.length ? `<dl class="kv">${fees.map((f) => `<dt>${esc(f.currency)}</dt><dd><b>${money(f.total, f.currency)}</b> on ${f.n} tip${f.n === 1 ? '' : 's'} &middot; ${money(f.covered, f.currency)} covered by tippers</dd>`).join('')}</dl>
<table class="rules"><thead><tr><th>When</th><th>From</th><th>Tip</th><th>Fee</th></tr></thead><tbody>${(stats.recentFees || []).map((r) => `<tr><td>${esc(new Date(r.ts).toISOString().slice(0, 16).replace('T', ' '))} UTC</td><td>${esc(r.donor)}</td><td>${money(r.amount, r.currency)}</td><td>${money(r.fee, r.currency)}${r.fee_covered ? ' <span class="pill ok">covered</span>' : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No service fees yet.</p>'}</section>`;
  body += feeHtml + reset;
  return layout({ title: 'Stats', user, csrf, body, flash, scripts: ['stats.js', 'stats-reset.js'] });
}

module.exports = { statsPage };
