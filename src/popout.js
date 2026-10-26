'use strict';
// Pop-out combined chat: GET /chat/popout (signed in, live via /api/chat/stream SSE) and GET /dock/chat/<overlay token>
// (OBS Custom Browser Dock, live via /ws/chat/<token>?role=chat&tts=0, never a TTS player). Same page, OBS-dock friendly:
// narrow-width first, selectable text, per-message copy, copy all visible, platform filters, auto-scroll with pause, density.
const H = require('./http');
const { esc } = require('./views');

const TOKEN = '([A-Za-z0-9_-]{20,100})';
const CSP = H.csp({ img: ['https://files.kick.com'] });

function popoutHtml({ token = '', title = 'Chat', csrf = '', uid = '', platforms = [], xState = '', chipOrder = null }) {
  const ovBase = token ? `/dock/overlay/${esc(token)}` : '/api/overlay';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="robots" content="noindex">${csrf ? `<meta name="csrf" content="${esc(csrf)}">` : ''}${chipOrder ? `<meta name="chip-order" content="${esc(chipOrder.join(','))}">` : ''}
<title>${esc(title)} - Off-Brand Stream Tools</title><link rel="icon" type="image/png" href="/static/icon-192.png">
<link rel="stylesheet" href="/static/chat-overlay.css"><link rel="stylesheet" href="/static/popout.css"><link rel="stylesheet" href="/static/overlay-controls.css"><link rel="stylesheet" href="/static/chat-stats.css"><link rel="stylesheet" href="/static/platform-icons.css"><link rel="stylesheet" href="/static/chip-rail.css"></head>
<body class="popout density-comfortable" data-token="${esc(token)}" data-mc-user="${esc(uid)}" data-platforms="${esc(platforms.join(','))}" data-x-state="${esc(xState)}">
<div class="po-info"><div class="cs-left" id="cs-left"></div><div class="cs-right" id="cs-right"></div></div>
<div id="chat-info" class="cs-panel-host"></div>
<header class="po-bar"><div class="po-filters" id="po-filters" role="group" aria-label="Platforms"></div>
<div class="po-tools"><button type="button" id="po-density" class="po-btn" aria-pressed="false" title="Compact / comfortable">Compact</button>
<button type="button" id="po-copyall" class="po-btn" title="Copy all visible messages">Copy all</button>
<button type="button" class="po-btn" data-ovc-toggle="po-ovc" aria-expanded="false" aria-controls="po-ovc">Overlay</button></div></header>
<section class="po-ovc" id="po-ovc" hidden aria-label="Overlay controls"><div data-ovc data-base="${ovBase}"></div></section>
<main id="po-log" class="po-log" aria-live="polite" tabindex="0"><p class="po-empty">Waiting for chat&hellip;</p></main>
<button type="button" id="po-jump" class="po-jump" hidden>&darr; New messages</button>
<div class="po-status" id="po-status" role="status"></div><div id="debug"></div>
<script src="/static/chat-common.js"></script><script src="/static/chip-rail.js"></script><script src="/static/stream-info.js"></script><script src="/static/chat-stats.js"></script><script src="/static/popout.js"></script><script src="/static/overlay-controls.js"></script></body></html>`;
}

function installPopout(ctx) {
  const { store, cfg, limits, auth } = ctx;
  const ip = (req) => H.clientIp(req, cfg.trustProxy);
  const pf = (uid) => ({ uid, platforms: ctx.chat ? ctx.chat.chatPlatforms(uid) : [], xState: ctx.chat && ctx.chat.xState ? ctx.chat.xState(uid) : '' });
  ctx.addRoutes({
    'GET /chat/popout'(req, res) {
      const u = ctx.requireUser(req, res); if (!u) return;
      H.html(res, 200, popoutHtml({ title: 'Chat', csrf: auth.csrfToken(req, res), ...pf(u.id), chipOrder: u.chipOrder || [] }), CSP);
    },
  });
  ctx.addDynamic('GET', new RegExp(`^/dock/chat/${TOKEN}$`), (req, res, m) => {
    if (!limits.badToken.blocked(ip(req), 30).ok) return H.json(res, 429, { error: 'too many requests' });
    const owner = store.getUserByOverlayToken(m[1]);
    if (!owner) { limits.badToken.hit(ip(req), 30, 60e3); return H.json(res, 404, { error: 'not found' }); }
    H.html(res, 200, popoutHtml({ token: m[1], title: 'Chat dock', ...pf(owner.id), chipOrder: (((store.getProfile(owner.id) || {}).ui_prefs || {}).chip_order) || [] }), CSP);
  });
  void auth;
}
module.exports = { installPopout, popoutHtml };
