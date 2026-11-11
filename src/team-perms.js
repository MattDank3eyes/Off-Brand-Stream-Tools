'use strict';
// Team role permission matrix (pure; shared by the server-side gate in src/team.js and the nav in src/views.js).
// When a user manages someone else's channel, EVERY request is checked here: anything not listed is denied
// (default deny), so owner-only areas (payment keys, API keys, connected accounts/OAuth, password/account,
// the Settings page itself, overlay/webhook token regeneration) are unreachable for team members.
const LIMITS = { mod: 5, editor: 3, admin: 1 };
const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', mod: 'Moderator', editor: 'Editor' };
const PERMS = {
  owner: ['view', 'mod', 'stats', 'edit', 'team', 'owner'],
  admin: ['view', 'mod', 'stats', 'edit', 'team'],
  mod: ['view', 'mod', 'stats'],
  editor: ['stats', 'edit'],
};
const RULES = [
  // view: dashboard + live chat (read)
  ['POST', '/settings/safety', 'mod|edit'], ['GET', '/commands', 'mod|edit'], ['POST', '/commands', 'edit'], ['POST', '/commands/toggle', 'mod|edit'],
  ['GET', '/broadcast', 'view|edit'], ['GET', '/broadcast/preview-draw.js', 'view|edit'], ['GET', '/broadcast/scene-edit.js', 'view|edit'], ['GET', '/broadcast/studio-bus.js', 'view|edit'], ['GET', '/broadcast/widgets.js', 'view|edit'], ['GET', '/broadcast/app.js', 'view|edit'], ['GET', '/broadcast/app.css', 'view|edit'], ['GET', '/broadcast/overlay-fixture.html', 'view|edit'], ['GET', '/broadcast/overlay-tone.html', 'view|edit'], ['GET', '/api/broadcast/destinations', 'view|edit'], ['GET', '/dashboard', 'view|edit'], ['GET', '/dashboard/chat', 'view'], ['GET', '/api/status', 'view|edit'], ['GET', '/api/dash/preview', 'view|edit'], ['POST', '/api/ui/prefs', 'view|edit|stats'], ['POST', '/api/dash/layout', 'view'], ['GET', '/api/stream-info', 'edit'], ['GET', '/api/stream-info/categories', 'edit'], ['POST', '/api/stream-info', 'edit'], ['POST', '/stats/reset', 'team'], ['POST', '/settings/timezone', 'owner'], ['POST', '/stats/reset/undo', 'team'], ['GET', '/api/overlay/control', 'mod|edit'], ['POST', '/api/overlay/visibility', 'edit'], ['POST', '/api/overlay/alerts', 'mod|edit'], ['POST', '/api/overlay/media', 'mod|edit'], ['POST', '/tips/review', 'mod'], ['POST', '/api/dash/preview/prefs', 'view|edit'], ['GET', '/api/chat/status', 'view'], ['GET', '/api/chat/stream', 'view'],
  ['POST', '/onboarding/dismiss', 'view'],
  ['GET', '/invite-people', 'view|edit'], ['GET', '/settings/referrals', 'view|edit'],
  // team chat: everyone on the team
  ['GET', '/api/team-chat', 'view|edit'], ['GET', '/api/team-chat/stream', 'view|edit'], ['POST', '/api/team-chat', 'view|edit'], ['GET', '/team-chat', 'view|edit'],
  // mod: moderation, TTS controls, replay/test alerts, link catcher
  ['POST', '/api/chat/moderate', 'mod'], ['POST', '/api/chat/mod-everywhere', 'mod'], ['GET', '/viewers', 'mod'], ['POST', '/viewers', 'mod'], ['GET', '/api/viewers/lookup', 'mod'], ['POST', '/api/chat/tts', 'mod'], ['POST', '/api/prefs/density', 'view'], ['POST', '/api/chat/adapter', 'mod'], ['POST', '/api/alerts/replay', 'mod'], ['POST', '/api/test-tip', 'mod'],
  ['GET', '/dashboard/links', 'mod'], ['GET', '/api/links', 'mod'], ['POST', '/settings/links/clear', 'mod'], ['POST', '/settings/links/dismiss', 'mod'],
  // stats
  ['GET', '/stats', 'stats'], ['GET', '/recap', 'stats'], ['POST', '/recap/auto-clip', 'edit'], ['GET', '/api/stats', 'stats'], ['GET', '/api/dashboard/stats', 'stats'],
  // edit: alerts, media, overlay/widget/chat settings, profile + tip page content (not payment), GIPHY
  ['GET', '/alerts', 'edit'], ['GET', '/settings/alerts', 'edit'], ['POST', '/settings/alerts', 'edit'], ['POST', '/settings/alerts/delete', 'edit'], ['POST', '/api/alerts/preview', 'edit'], ['POST', '/api/alerts/test', 'edit'],
  ['POST', '/settings/giphy', 'edit'], ['POST', '/settings/overlay', 'edit'], ['GET', '/settings/chat', 'edit'], ['POST', '/settings/chat', 'edit'],
  ['GET', '/settings/media', 'edit'], ['GET', '/api/media', 'edit'], ['POST', '/api/media', 'edit'], ['POST', '/settings/media/delete', 'edit'], ['POST', '/settings/media/remove', 'edit'],
  ['GET', '/settings/profile', 'edit'], ['POST', '/settings/profile', 'edit'], ['POST', '/settings/tip-page', 'edit'], ['POST', '/settings/tip-page/visibility', 'edit'],
  ['POST', '/settings/appearance', 'edit'], ['POST', '/settings/alert-style', 'edit'], ['POST', '/settings/studio', 'edit'], ['POST', '/settings/goal/reset', 'edit'],
];
// dashboard cards each role sees (anything else is not rendered for that role)
const CARD_PERM = { scenes: 'view', audio: 'view', preview: 'view|edit', overlay: 'mod|edit', chat: 'view', streaminfo: 'edit', teamchat: 'edit', tiles: 'stats', breakdown: 'stats', events: 'view', top: 'stats', goal: 'edit|stats', tts: 'mod', links: 'mod', test: 'mod', connections: 'owner', media: 'mod' };
const RULE_MAP = new Map(RULES.map(([m, p, perm]) => [`${m} ${p}`, perm]));
// paths that never act on a channel's private data (public pages, token URLs, assets, the actor's own team/session routes)
const NEUTRAL = /^\/(static\/|overlay\/|studio\/|dock\/|support$|webhook\/|tip\/|media\/|chat\/|chat-audio\/|widget\/|ws\b|team(\/|$)|logout$|login$|signup$|health$|sw\.js$|manifest\.webmanifest$|offline$|favicon\.ico$|$)/;
const can = (role, perm) => !!(PERMS[role] && String(perm).split('|').some((x) => PERMS[role].includes(x)));   // 'mod|edit' = either
const permFor = (method, path) => RULE_MAP.get(`${method === 'HEAD' ? 'GET' : method} ${path}`) || null;
function allowed(role, method, path) {
  if (role === 'owner') return true;
  if (NEUTRAL.test(path)) return true;
  const perm = permFor(method, path);
  return !!perm && can(role, perm);
}
module.exports = { CARD_PERM, LIMITS, ROLE_LABEL, PERMS, RULES, can, permFor, allowed };
