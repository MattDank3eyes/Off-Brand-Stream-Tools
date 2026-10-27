'use strict';
// Clips for hype moments, official APIs only:
//  - Twitch: POST /helix/clips (scope clips:edit) while live, the moment a hype moment fires (toggle on /recap). Twitch
//    captures the ~30 s before the call. GET /helix/clips?id= fills in the thumbnail a few seconds later.
//  - Twitch VOD: GET /helix/videos?user_id&type=archive -> https://www.twitch.tv/videos/<id>?t=1h2m3s
//  - YouTube: no public clip API; the live video id + actualStartTime give https://youtu.be/<id>?t=<s> (the live video
//    becomes the VOD).
//  - Kick, Rumble, X, TikTok: no official clip or VOD-timestamp API, so the moment keeps its stream timestamp only.
// AI pick: local heuristic ranking + title/caption (no paid API).
const HELIX = 'https://api.twitch.tv/helix';
const LEAD_S = 20;   // deep links start a bit before the peak
const KW = [/\bclip\s*(it|that)\b/i, /\blo+l+\b/i, /\blmf?a+o+\b/i, /\bomg\b/i, /\bpog(gers|champ)?\b/i, /\bkekw?\b/i, /\blul\b/i, /\bno\s*way\b/i, /\bw+\b/i, /\binsane\b/i, /\bholy\b/i, /\bwtf\b/i, /😂|🤣|🔥|💀|😱|😭/u];
const FUNNY = /\blo+l+\b|\blmf?a+o+\b|\bkekw?\b|\blul\b|😂|🤣|💀/iu, WOW = /\bpog|\binsane\b|\bholy\b|\bno\s*way\b|\bomg\b|🔥|😱/iu;
const hmsT = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return `${h ? h + 'h' : ''}${h || m ? m + 'm' : ''}${x}s`; };

function features(m) {
  const meta = m.meta || {}; const texts = Array.isArray(meta.texts) ? meta.texts : [];
  let kw = 0, clipCalls = 0, funny = 0, wow = 0;
  for (const t of texts) { if (KW.some((r) => r.test(t))) kw++; if (KW[0].test(t)) clipCalls++; if (FUNNY.test(t)) funny++; if (WOW.test(t)) wow++; }
  return { msgs: Number(meta.msgs) || 0, kw, clipCalls, funny, wow, emotes: Number(meta.emotes) || 0, tip: Number(meta.tip) || 0, subs: Number(meta.subs) || 0, donor: meta.donor || '' };
}
// 0..100. Chat spike size, money, subs, hype words, emotes, and a manual !clip all count.
function scoreMoment(m) {
  const f = features(m);
  const spike = m.kind === 'chat' ? Math.min(30, (Number(m.score) || 0) * 4) : 0;
  const s = spike + Math.min(20, f.msgs * 0.6) + Math.min(25, f.tip * 0.5) + Math.min(15, f.subs * 1.5) + Math.min(20, f.kw * 2 + f.clipCalls * 4) + Math.min(10, f.emotes * 0.5) + (m.kind === 'manual' ? 25 : 0);
  return Math.round(Math.min(100, s));
}
function writeTitle(m) {
  const f = features(m);
  let title, caption;
  if (m.kind === 'tip' && f.tip) { title = `${f.donor || 'Chat'} drops a ${f.tip >= 100 ? 'huge ' : ''}tip`; caption = `${f.donor || 'Someone'} just tipped and chat lost it 💸`; }
  else if (m.kind === 'subs' && f.subs) { title = `${f.subs} gifted subs from ${f.donor || 'chat'}`; caption = `${f.donor || 'Someone'} gifted ${f.subs} subs 🎁 thank you!`; }
  else if (m.kind === 'manual') { title = 'Clipped live by chat'; caption = 'Chat said clip it, so here it is ✂️'; }
  else if (f.funny >= f.wow && f.funny >= 2) { title = 'Chat could not stop laughing'; caption = `${f.msgs} messages of pure LOL in 30 seconds 😂`; }
  else if (f.wow >= 2) { title = 'Chat went wild'; caption = `No way. ${f.msgs} messages in 30 seconds 🔥`; }
  else { title = 'Big chat moment'; caption = `Chat exploded with ${f.msgs || 'a ton of'} messages 🔥`; }
  if (f.clipCalls >= 2 && m.kind !== 'manual') title += ' (chat said clip it)';
  return { title: title.slice(0, 100), caption: caption.slice(0, 200) };
}
function aiPick(moments, n = 3) {
  return moments.map((m) => ({ ...m, ai: scoreMoment(m), ...writeTitle(m) })).sort((a, b) => b.ai - a.ai || a.ts - b.ts).map((m, i) => ({ ...m, pick: i < n && m.ai >= 15 }));
}

function createClips(ctx) {
  const { store, cfg, log } = ctx; const db = store.db;
  const fetchImpl = () => ctx.fetchImpl || globalThis.fetch;
  db.exec(`CREATE TABLE IF NOT EXISTS hype_clips (moment_id INTEGER NOT NULL, platform TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', thumb TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', clip_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (moment_id, platform));
CREATE TABLE IF NOT EXISTS hype_videos (user_id INTEGER NOT NULL, platform TEXT NOT NULL, video_id TEXT NOT NULL, started_at INTEGER NOT NULL, PRIMARY KEY (user_id, platform, video_id));`);
  try { db.exec('ALTER TABLE user_settings ADD COLUMN auto_clip INTEGER NOT NULL DEFAULT 1'); } catch { /* exists */ }
  const q = {
    put: db.prepare(`INSERT INTO hype_clips (moment_id, platform, url, thumb, status, error, clip_id, created_at) VALUES (@moment_id, @platform, @url, @thumb, @status, @error, @clip_id, @now)
      ON CONFLICT(moment_id, platform) DO UPDATE SET url = excluded.url, thumb = CASE WHEN excluded.thumb != '' THEN excluded.thumb ELSE hype_clips.thumb END, status = excluded.status, error = excluded.error, clip_id = CASE WHEN excluded.clip_id != '' THEN excluded.clip_id ELSE hype_clips.clip_id END`),
    forSession: db.prepare('SELECT c.* FROM hype_clips c JOIN hype_moments m ON m.id = c.moment_id WHERE m.session_id = ?'),
    vodPut: db.prepare('INSERT OR REPLACE INTO hype_videos (user_id, platform, video_id, started_at) VALUES (?, ?, ?, ?)'),
    vods: db.prepare('SELECT * FROM hype_videos WHERE user_id = ? AND started_at BETWEEN ? AND ? ORDER BY started_at DESC'),
    auto: db.prepare('SELECT auto_clip FROM user_settings WHERE user_id = ?'),
    setAuto: db.prepare('UPDATE user_settings SET auto_clip = ? WHERE user_id = ?'),
  };
  const helix = () => cfg.twitchHelixBase || HELIX;
  const ta = () => ctx.twitchAuth;
  const autoOn = (uid) => { const r = q.auto.get(uid); return !r || r.auto_clip !== 0; };
  function twitchState(uid) {
    const a = ta() && ta().account(uid);
    if (!a) return { state: 'not_connected' };
    if (!(ta().scopes(uid) || []).includes('clips:edit')) return { state: 'needs_scope', login: a.login };
    return { state: 'ready', login: a.login, userId: a.user_id };
  }
  async function tw(uid, path, method = 'GET') {
    const tok = await ta().bearer(uid); if (!tok) throw new Error('Twitch not connected');
    const r = await fetchImpl()(helix() + path, { method, headers: { 'Client-Id': ta().clientId(uid), Authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`Twitch ${r.status} ${String(j.message || '').slice(0, 80)}`), { status: r.status });
    return j;
  }
  const lastClip = new Map();
  async function clipTwitch(uid, m) {
    const st = twitchState(uid); if (st.state !== 'ready' || !autoOn(uid)) return null;
    const prev = lastClip.get(uid) || 0; if (Date.now() - prev < 45e3) return null;   // Twitch rate-limits clip creation
    lastClip.set(uid, Date.now());
    const base = { moment_id: m.id, platform: 'twitch', thumb: '', clip_id: '', now: Date.now() };
    try {
      const j = await tw(uid, `/clips?broadcaster_id=${encodeURIComponent(st.userId)}`, 'POST');
      const c = j.data && j.data[0]; if (!c || !/^[\w-]{3,120}$/.test(String(c.id))) throw new Error('Twitch returned no clip');
      q.put.run({ ...base, url: `https://clips.twitch.tv/${c.id}`, status: 'created', error: '', clip_id: String(c.id) });
      log.info(`[user ${uid}] [clips] Twitch clip ${c.id} for moment ${m.id}`);
      const t = setTimeout(() => fillThumb(uid, m.id, String(c.id)).catch(() => {}), ctx.clipThumbDelayMs ?? 15000); if (t.unref) t.unref();
      return c.id;
    } catch (e) {
      const why = e.status === 404 ? 'Not live on Twitch' : e.status === 401 || e.status === 403 ? 'Reconnect Twitch to allow clips' : e.status === 429 ? 'Twitch rate limit, try later' : 'Twitch clip failed';
      q.put.run({ ...base, url: '', status: 'error', error: why });
      log.warn(`[user ${uid}] [clips] ${e.message}`); return null;
    }
  }
  async function fillThumb(uid, momentId, clipId) {
    const j = await tw(uid, `/clips?id=${encodeURIComponent(clipId)}`); const c = j.data && j.data[0]; if (!c) return;
    const thumb = /^https:\/\/[\w.-]+\.(jtvnw\.net|twitch\.tv|twitchcdn\.net)\/\S{1,400}$/.test(String(c.thumbnail_url || '')) ? String(c.thumbnail_url) : '';
    const url = /^https:\/\/clips\.twitch\.tv\/[\w-]+$/.test(String(c.url || '')) ? String(c.url) : `https://clips.twitch.tv/${clipId}`;
    q.put.run({ moment_id: momentId, platform: 'twitch', url, thumb, status: 'ready', error: '', clip_id: clipId, now: Date.now() });
  }
  // YouTube: called by the adapter when it attaches to a live video
  function noteVod(uid, platform, videoId, startedAt) {
    if (!/^[\w-]{6,40}$/.test(String(videoId || '')) || !Number.isFinite(startedAt)) return;
    q.vodPut.run(uid, platform, String(videoId), startedAt);
  }
  // the live video(s) that cover a session: started before it ended and at most 12 h before it began
  const vodsFor = (uid, v) => { const seen = new Set(); return q.vods.all(uid, v.start - 12 * 3600e3, v.last).filter((x) => (seen.has(x.platform) ? false : seen.add(x.platform))); };
  // Twitch VOD (archive) for a finished or running session: looked up when the recap is opened
  async function findTwitchVod(uid, session) {
    const st = twitchState(uid); if (st.state === 'not_connected') return;
    if (vodsFor(uid, session).some((v) => v.platform === 'twitch')) return;
    try {
      const j = await tw(uid, `/videos?user_id=${encodeURIComponent((ta().account(uid) || {}).user_id)}&type=archive&first=5`);
      const v = (j.data || []).find((x) => { const c = Date.parse(x.created_at); return c <= session.last && c >= session.start - 3 * 3600e3; });
      if (v && /^\d{1,20}$/.test(String(v.id))) q.vodPut.run(uid, 'twitch', String(v.id), Date.parse(v.created_at));
    } catch (e) { log.info(`[clips] twitch vod lookup: ${e.message}`); }
  }
  function linksFor(m, vods) {
    const out = [];
    for (const v of vods) {
      const off = Math.max(0, Math.floor((m.ts - v.started_at) / 1000) - LEAD_S);
      if (v.platform === 'youtube') out.push({ platform: 'youtube', kind: 'vod', url: `https://youtu.be/${v.video_id}?t=${off}`, thumb: `https://i.ytimg.com/vi/${v.video_id}/mqdefault.jpg` });
      if (v.platform === 'twitch') out.push({ platform: 'twitch', kind: 'vod', url: `https://www.twitch.tv/videos/${v.video_id}?t=${hmsT(off)}`, thumb: '' });
    }
    return out;
  }
  // Everything the recap needs, ranked by the AI pick
  function forSession(uid, v) {
    const clips = q.forSession.all(v.id); const vods = vodsFor(uid, v);
    return aiPick(v.moments).map((m) => {
      const c = clips.filter((x) => x.moment_id === m.id).map((x) => ({ platform: x.platform, kind: 'clip', url: x.url, thumb: x.thumb, status: x.status, error: x.error }));
      return { ...m, clips: c, links: linksFor(m, vods) };
    });
  }
  function onMoment(uid, m) { return clipTwitch(uid, m); }
  return { onMoment, noteVod, findTwitchVod, forSession, twitchState, autoOn, setAuto: (uid, on) => q.setAuto.run(on ? 1 : 0, uid), fillThumb };
}
module.exports = { createClips, scoreMoment, writeTitle, aiPick, features, hmsT };
