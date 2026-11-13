'use strict';
// Camera and screen are separate preview feeds. Starting, replacing, or
// failing one does not stop the other.

function watchDecision(active, request) {
  const kind = request && request.kind;
  const key = request && request.key ? String(request.key) : kind;
  const current = Object.assign({}, active || {});
  if (!kind) return { action: 'reject', active: current, stop: [] };
  if (current[kind] && current[kind] === key && !request.replace) {
    return { action: 'reuse', active: current, stop: [] };
  }
  const next = Object.assign({}, current, { [kind]: key });
  return { action: 'start', active: next, stop: current[kind] ? [kind] : [] };
}

function failFeed(active, kind) {
  const next = Object.assign({}, active || {});
  if (kind) delete next[kind];
  return next;
}

module.exports = { watchDecision, failFeed };
