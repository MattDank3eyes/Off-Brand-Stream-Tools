'use strict';
// Shared by the overlay (browser) and the server tests (Node): rule matching + template rendering.
// No DOM access here; the overlay renders the result with textContent only.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AlertCore = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const FONTS = {
    system: 'system-ui, "Segoe UI", Roboto, sans-serif',
    serif: 'Georgia, "Times New Roman", serif',
    mono: 'ui-monospace, Consolas, "Courier New", monospace',
    rounded: '"Trebuchet MS", "Arial Rounded MT Bold", Verdana, sans-serif',
    impact: 'Impact, "Arial Black", sans-serif',
    comic: '"Comic Sans MS", "Comic Neue", cursive',
  };
  // Highest tier that fits: enabled rules of the event's type whose min_amount <= amount; ties -> newest rule.
  function pickRule(rules, ev) {
    if (!Array.isArray(rules) || !ev) return null;
    const type = ev.event_type || 'tip';
    const amount = ruleValue(ev);
    let best = null;
    for (const r of rules) {
      if (!r || !r.enabled || r.event_type !== type || !(amount >= Number(r.min_amount || 0))) continue;
      if (!best || r.min_amount > best.min_amount || (r.min_amount === best.min_amount && r.id > best.id)) best = r;
    }
    return best;
  }
  // Non-money events (Kick follows/subs/gifted subs/KICKs) carry amount 0 and a `count`: KICKs sent, subs gifted,
  // or months subscribed. Rule tiers ("minimum") compare against the count for KICKs and gifted subs.
  const COUNT_TYPES = { kicks: 1, gift_sub: 1, raid: 1 };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  function countOf(ev) { const n = Math.floor(Number(ev && ev.count)); return Number.isFinite(n) && n > 0 ? n : 0; }
  function ruleValue(ev) { return COUNT_TYPES[ev.event_type] ? countOf(ev) : (Number(ev.amount) || 0); }
  // What {amount} means for this event: money for tips/rants, "500 KICKs", "5 subs", "3 months", or "".
  function amountText(ev, fmt) {
    const n = countOf(ev);
    switch (ev.event_type) {
      case 'kicks': return plural(n, 'KICK', 'KICKs');
      case 'gift_sub': return plural(n || 1, 'sub', 'subs');
      case 'sub': return n > 1 ? plural(n, 'month', 'months') : '';
      case 'follow': return '';
      case 'raid': return plural(n, 'viewer', 'viewers');
      default: return fmt(ev.amount, ev.currency);
    }
  }
  // Default card / speech text when no custom rule matches: { verb, amount } -> "<donor> <verb> <amount>"
  function headline(ev, fmtAmount) {
    const fmt = typeof fmtAmount === 'function' ? fmtAmount : (a, c) => `${Number(a).toFixed(2)} ${c}`;
    const n = countOf(ev);
    switch (ev.event_type) {
      case 'follow': return { verb: 'followed', amount: '' };
      case 'sub': return { verb: n > 1 ? 'resubscribed for' : 'subscribed', amount: n > 1 ? plural(n, 'month', 'months') : '' };
      case 'gift_sub': return { verb: 'gifted', amount: plural(n || 1, 'sub', 'subs') };
      case 'kicks': return { verb: 'sent', amount: plural(n, 'KICK', 'KICKs') };
      case 'raid': return { verb: 'raided with', amount: plural(n, 'viewer', 'viewers') };
      default: return { verb: 'tipped', amount: fmt(ev.amount, ev.currency) };
    }
  }
  // "{donor} tipped {amount}!" -> plain text. Unknown placeholders are left as typed.
  function renderTemplate(tpl, ev, fmtAmount) {
    const fmt = typeof fmtAmount === 'function' ? fmtAmount : (a, c) => `${Number(a).toFixed(2)} ${c}`;
    const vals = {
      donor: ev.donor || 'Anonymous', name: ev.donor || 'Anonymous', user: ev.donor || 'Anonymous', amount: amountText(ev, fmt), currency: COUNT_TYPES[ev.event_type] || ev.event_type === 'follow' || ev.event_type === 'sub' ? '' : (ev.currency || ''),
      message: ev.message || '', platform: ev.platform || '', source: ev.source || '', type: ev.event_type || 'tip', count: String(countOf(ev)),
    };
    return String(tpl || '').replace(/\{(donor|name|user|amount|currency|message|platform|source|type|count)\}/g, (m, k) => String(vals[k])).replace(/\s{2,}/g, ' ').trim();
  }
  return { FONTS, pickRule, renderTemplate, headline, ruleValue, amountText };
}));
