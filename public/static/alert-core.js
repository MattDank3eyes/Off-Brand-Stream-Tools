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
    const amount = Number(ev.amount) || 0;
    let best = null;
    for (const r of rules) {
      if (!r || !r.enabled || r.event_type !== type || !(amount >= Number(r.min_amount || 0))) continue;
      if (!best || r.min_amount > best.min_amount || (r.min_amount === best.min_amount && r.id > best.id)) best = r;
    }
    return best;
  }
  // "{donor} tipped {amount}!" -> plain text. Unknown placeholders are left as typed.
  function renderTemplate(tpl, ev, fmtAmount) {
    const fmt = typeof fmtAmount === 'function' ? fmtAmount : (a, c) => `${Number(a).toFixed(2)} ${c}`;
    const vals = {
      donor: ev.donor || 'Anonymous', amount: fmt(ev.amount, ev.currency), currency: ev.currency || '',
      message: ev.message || '', platform: ev.platform || '', source: ev.source || '', type: ev.event_type || 'tip',
    };
    return String(tpl || '').replace(/\{(donor|amount|currency|message|platform|source|type)\}/g, (m, k) => String(vals[k]));
  }
  return { FONTS, pickRule, renderTemplate };
}));
