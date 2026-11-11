'use strict';
// Logged-in settings for phase 2: AI voices / media share / chat voice commands, the streamer's own ElevenLabs key,
// and YouTube ("Connect YouTube" Google OAuth + own API key). Owner-only (not in team-perms RULES).
const H = require('../http');
const { newToken } = require('../crypto');
const { validateVoiceCfg } = require('../voices');

const OAUTH_TTL_MS = 10 * 60e3;

module.exports = function voiceRoutes(ctx) {
  const { cfg, store, cr, auth, log } = ctx;
  const back = (res, code) => H.redirect(res, `/settings/profile?saved=${code}#voices`, 303);
  const pending = new Map();
  const redirectUri = (req) => `${H.baseUrl(req, cfg)}/auth/youtube/callback`;
  const yt = () => ctx.youtubeAuth;
  const refreshYt = (uid) => { if (ctx.chat && ctx.chat.refreshLinks) ctx.chat.refreshLinks(uid); };
  const fail = (req, res, u, error) => (ctx.renderSettings ? ctx.renderSettings(req, res, u, { status: 400, error }) : H.json(res, 400, { error }));

  return {
    async 'POST /settings/voices'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      store.updateProfile(p.u.id, validateVoiceCfg(p.f).value);
      back(res, 'voices');
    },
    async 'POST /settings/elevenlabs'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'elevenlabs'); ctx.voices.forget(p.u.id); return back(res, 'elevenlabs_removed'); }
      const key = String(p.f.key || '').trim();
      if (!/^(sk_)?[A-Za-z0-9]{20,80}$/.test(key)) return back(res, 'elevenlabs_bad');
      store.putIntegration(p.u.id, 'elevenlabs', cr.encrypt(key, `u${p.u.id}:elevenlabs`)); ctx.voices.forget(p.u.id);
      back(res, 'elevenlabs');
    },
    async 'POST /settings/youtube-key'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { store.deleteIntegration(p.u.id, 'youtube_key'); refreshYt(p.u.id); return H.redirect(res, '/settings?saved=youtube_key_removed#youtube', 303); }
      const key = String(p.f.key || '').trim();
      if (!/^AIza[A-Za-z0-9_-]{30,40}$/.test(key)) return fail(req, res, p.u, 'That does not look like a YouTube Data API key (it starts with "AIza").');
      store.putIntegration(p.u.id, 'youtube_key', cr.encrypt(key, `u${p.u.id}:youtube_key`)); refreshYt(p.u.id);
      H.redirect(res, '/settings?saved=youtube_key#youtube', 303);
    },
    async 'POST /settings/youtube/connect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (!yt().enabled()) return fail(req, res, p.u, 'Connect YouTube is not set up on this server yet. Paste your own YouTube API key instead.');
      const now = Date.now();
      for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
      const state = newToken(24);
      pending.set(state, { uid: p.u.id, sid: auth.currentSession(req).id, exp: now + OAUTH_TTL_MS });
      H.redirect(res, yt().authorizeUrl({ state, redirectUri: redirectUri(req) }));
    },
    async 'GET /auth/youtube/callback'(req, res) {
      const desk = ctx.desktopBroker && ctx.desktopBroker.handoff(req.query.get('state') || '');
      if (desk) {
        try { return H.redirect(res, await ctx.desktopBroker.finish(desk, req.query.get('code') || '')); }
        catch (e) { return H.html(res, e.status || 502, e.message); }
      }
      if (ctx.socialLogin && ctx.socialLogin.owns(req.query.get('state') || '')) return ctx.socialLogin.callback('youtube', req, res);
      const u = ctx.requireUser(req, res); if (!u) return;
      const state = req.query.get('state') || '';
      const entry = pending.get(state); if (entry) pending.delete(state);
      if (!entry || entry.kind === 'twitch' || entry.exp < Date.now() || entry.uid !== u.id || entry.sid !== auth.currentSession(req).id) return fail(req, res, u, 'YouTube sign-in expired. Click "Connect YouTube" again.');
      if (req.query.get('error')) return fail(req, res, u, `YouTube connection was not completed (${String(req.query.get('error')).slice(0, 60)}).`);
      const code = req.query.get('code');
      if (!code || code.length > 1024) return fail(req, res, u, 'Google did not return an authorization code.');
      try { const r = await yt().exchange(u.id, code, redirectUri(req)); if (ctx.socialLogin && r && r.id) ctx.socialLogin.link('youtube', r.id, u.id); } catch (e) { log.warn(`[youtube] user ${u.id} oauth failed: ${e.message}`); return fail(req, res, u, 'YouTube connection failed. Try again.'); }
      refreshYt(u.id);
      H.redirect(res, '/settings?saved=youtube_connected#youtube');
    },
    async 'POST /settings/twitch/connect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (!ctx.twitchAuth.enabled()) return fail(req, res, p.u, 'Connect Twitch is not set up on this server yet. Twitch chat still works from your Twitch link.');
      const now = Date.now(); for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
      const state = newToken(24);
      pending.set(state, { uid: p.u.id, sid: auth.currentSession(req).id, exp: now + OAUTH_TTL_MS, kind: 'twitch' });
      H.redirect(res, ctx.twitchAuth.authorizeUrl({ state, redirectUri: `${H.baseUrl(req, cfg)}/auth/twitch/callback` }));
    },
    async 'GET /auth/twitch/callback'(req, res) {
      const desk = ctx.desktopBroker && ctx.desktopBroker.handoff(req.query.get('state') || '');
      if (desk) {
        try { return H.redirect(res, await ctx.desktopBroker.finish(desk, req.query.get('code') || '')); }
        catch (e) { return H.html(res, e.status || 502, e.message); }
      }
      if (ctx.socialLogin && ctx.socialLogin.owns(req.query.get('state') || '')) return ctx.socialLogin.callback('twitch', req, res);
      const u = ctx.requireUser(req, res); if (!u) return;
      const entry = pending.get(req.query.get('state') || ''); if (entry) pending.delete(req.query.get('state'));
      if (!entry || entry.kind !== 'twitch' || entry.exp < Date.now() || entry.uid !== u.id || entry.sid !== auth.currentSession(req).id) return fail(req, res, u, 'Twitch sign-in expired. Click "Connect Twitch" again.');
      if (req.query.get('error')) return fail(req, res, u, `Twitch connection was not completed (${String(req.query.get('error')).slice(0, 60)}).`);
      const code = req.query.get('code'); if (!code || code.length > 512) return fail(req, res, u, 'Twitch did not return an authorization code.');
      try { await ctx.twitchAuth.exchange(u.id, code, `${H.baseUrl(req, cfg)}/auth/twitch/callback`); const a = ctx.twitchAuth.account(u.id); if (ctx.socialLogin && a) ctx.socialLogin.link('twitch', String(a.user_id), u.id); } catch (e) { log.warn(`[twitch] user ${u.id} oauth failed: ${e.message}`); return fail(req, res, u, 'Twitch connection failed. Try again.'); }
      refreshYt(u.id);
      H.redirect(res, '/settings?saved=twitch_connected#twitch');
    },
    async 'POST /settings/twitch-keys'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      if (p.f.action === 'remove') { ctx.twitchAuth.removeManual(p.u.id); refreshYt(p.u.id); return H.redirect(res, '/settings?saved=twitch_disconnected#twitch', 303); }
      const id = String(p.f.client_id || '').trim(), tok = String(p.f.token || '').trim().replace(/^oauth:/, '');
      if (!/^[a-z0-9]{20,40}$/.test(id) || !/^[a-z0-9]{20,40}$/.test(tok)) return fail(req, res, p.u, 'Paste your Twitch app Client ID and a user access token for it.');
      try { await ctx.twitchAuth.saveManual(p.u.id, id, tok); } catch (e) { return fail(req, res, p.u, `Twitch rejected those keys: ${e.message}.`); }
      refreshYt(p.u.id);
      H.redirect(res, '/settings?saved=twitch_connected#twitch', 303);
    },
    async 'POST /settings/twitch/disconnect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      await ctx.twitchAuth.revoke(p.u.id); refreshYt(p.u.id);
      H.redirect(res, '/settings?saved=twitch_disconnected#twitch', 303);
    },
    async 'POST /settings/youtube/disconnect'(req, res) {
      const p = await ctx.postForm(req, res); if (!p) return;
      await yt().revoke(p.u.id); refreshYt(p.u.id);
      H.redirect(res, '/settings?saved=youtube_disconnected#youtube', 303);
    },
  };
};
