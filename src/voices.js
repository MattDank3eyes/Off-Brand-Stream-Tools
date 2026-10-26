'use strict';
// AI voices for paid TTS tips and !voice chat commands.
//
// Free voices: eSpeak NG (installed in the Docker image, offline, no per-use cost) with pitch/speed "characters".
//   Robotic but free; this is the default path and costs nothing beyond server CPU.
// Premium voices (optional, per streamer): ElevenLabs with the STREAMER'S OWN API key (stored encrypted). Their
//   account pays per character; our server never pays. Voice list + preview samples come from their account.
const ELEVEN_API = 'https://api.elevenlabs.io';

// espeak voice ids follow the engine regex in src/chat/tts/engines.js (lang[+variant]).
const FREE_VOICES = [
  { id: 'narrator', label: 'Narrator', espeak: 'en-us+m3', pitch: 45, rate: 1, blurb: 'Clear, neutral' },
  { id: 'robot', label: 'Robot', espeak: 'en-us+klatt', pitch: 30, rate: 0.95, blurb: 'Beep boop classic' },
  { id: 'chipmunk', label: 'Chipmunk', espeak: 'en-us+f3', pitch: 99, rate: 1.35, blurb: 'High and fast' },
  { id: 'deep', label: 'Deep Voice', espeak: 'en-us+m7', pitch: 5, rate: 0.85, blurb: 'Low and slow' },
  { id: 'lady', label: 'Lady', espeak: 'en-us+f2', pitch: 60, rate: 1, blurb: 'Bright female' },
  { id: 'british', label: 'British', espeak: 'en-gb+m1', pitch: 45, rate: 1, blurb: 'Posh accent' },
  { id: 'scottish', label: 'Scottish', espeak: 'en-gb-scotland+m2', pitch: 40, rate: 1, blurb: 'Aye' },
  { id: 'whisper', label: 'Whisper', espeak: 'en-us+whisper', pitch: 50, rate: 0.9, blurb: 'Spooky quiet' },
  { id: 'granny', label: 'Granny', espeak: 'en-us+f4', pitch: 75, rate: 0.8, blurb: 'Slow and shaky' },
  { id: 'announcer', label: 'Announcer', espeak: 'en-us+m6', pitch: 25, rate: 1.1, blurb: 'Hype man' },
];
const FREE_IDS = new Set(FREE_VOICES.map((v) => v.id));
const SAMPLE_TEXT = 'Thanks for the tip! This is how your message will sound on stream.';
const EL_ID = /^el:[A-Za-z0-9]{8,40}$/;

const DEFAULT_CFG = { tts_tips: 0, tts_min: 2, media: 0, media_min: 5, media_max_sec: 60, media_approval: 1, media_block: '', chat_cmds: 0, chat_perm: 'everyone', voices: FREE_VOICES.map((v) => v.id) };
function voiceCfg(p) {
  let c = {}; try { c = typeof p.voice_cfg === 'string' ? JSON.parse(p.voice_cfg || '{}') : (p.voice_cfg || {}); } catch { c = {}; }
  const out = { ...DEFAULT_CFG, ...c };
  if (!Array.isArray(out.voices)) out.voices = DEFAULT_CFG.voices;
  return out;
}
function validateVoiceCfg(f) {
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n * 100) / 100)) : d; };
  const voices = [...[].concat(f.voices || []), ...Object.keys(f).filter((k) => k.startsWith('v_') && f[k]).map((k) => k.slice(2))].map(String).filter((v) => FREE_IDS.has(v) || EL_ID.test(v)).slice(0, 60);
  return { value: { voice_cfg: JSON.stringify({
    tts_tips: f.tts_tips ? 1 : 0, tts_min: num(f.tts_min, 2, 1, 10000), media: f.media ? 1 : 0, media_min: num(f.media_min, 5, 1, 10000),
    media_max_sec: Math.round(num(f.media_max_sec, 60, 5, 300)), chat_cmds: f.chat_cmds ? 1 : 0,
    media_approval: f.media_approval === undefined || [].concat(f.media_approval).map(String).includes('1') ? 1 : 0, media_block: String(f.media_block || '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, 1000),
    chat_perm: ['everyone', 'subs', 'mods'].includes(f.chat_perm) ? f.chat_perm : 'everyone', voices,
  }) } };
}

function createVoiceService({ store, tips, engines, fetchImpl = globalThis.fetch, elevenBase = ELEVEN_API, log }) {
  const elCache = new Map();   // userId -> { at, voices: [{id,label,preview}] }
  const sampleCache = new Map();
  const elKey = (uid) => (tips.readSecret(uid, 'elevenlabs') || null);
  async function elevenVoices(uid) {
    const key = elKey(uid); if (!key) return [];
    const c = elCache.get(uid); if (c && Date.now() - c.at < 10 * 60e3) return c.voices;
    try {
      const r = await fetchImpl(`${elevenBase}/v1/voices`, { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('ElevenLabs HTTP ' + r.status);
      const j = await r.json();
      const voices = (j.voices || []).filter((v) => /^[A-Za-z0-9]{8,40}$/.test(v.voice_id)).slice(0, 50).map((v) => ({
        id: 'el:' + v.voice_id, label: String(v.name || 'Voice').slice(0, 40), blurb: 'Premium (ElevenLabs)', premium: true,
        preview: typeof v.preview_url === 'string' && /^https:\/\/[a-z0-9.-]+\.(googleapis\.com|elevenlabs\.io)\//.test(v.preview_url) ? v.preview_url : '' }));
      elCache.set(uid, { at: Date.now(), voices });
      return voices;
    } catch (e) { log && log.warn(`[voices] user ${uid} ElevenLabs list failed: ${e.message}`); elCache.set(uid, { at: Date.now() - 9 * 60e3, voices: [] }); return []; }
  }
  // all voices, plus `enabled` per the streamer's config
  async function list(uid, p = store.getProfile(uid)) {
    const cfg = voiceCfg(p); const on = new Set(cfg.voices);
    const all = [...FREE_VOICES.map((v) => ({ id: v.id, label: v.label, blurb: v.blurb, premium: false })), ...(await elevenVoices(uid))];
    return all.map((v) => ({ ...v, enabled: on.has(v.id) || (v.premium && !cfg.voices.some((x) => x.startsWith('el:'))), command: '!' + v.label.toLowerCase().replace(/[^a-z0-9]+/g, '') }));
  }
  async function enabled(uid, p) { return (await list(uid, p)).filter((v) => v.enabled); }
  async function synthesize(uid, voiceId, text) {
    const free = FREE_VOICES.find((v) => v.id === voiceId);
    if (free) return engines.synthesize('espeak-ng', text, { voice: free.espeak, rate: free.rate, pitch: free.pitch, volume: 1 });
    if (EL_ID.test(voiceId)) {
      const key = elKey(uid); if (!key) throw new Error('ElevenLabs key missing');
      const r = await fetchImpl(`${elevenBase}/v1/text-to-speech/${voiceId.slice(3)}?output_format=mp3_44100_64`, {
        method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text: String(text).slice(0, 500), model_id: 'eleven_flash_v2_5' }), signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('ElevenLabs TTS HTTP ' + r.status);
      const data = Buffer.from(await r.arrayBuffer());
      if (data.length < 100 || data.length > 8 * 1024 * 1024) throw new Error('ElevenLabs audio size unexpected');
      return { mime: 'audio/mpeg', data };
    }
    throw new Error('unknown voice');
  }
  // free voice sample, cached (same text for everyone)
  async function sample(voiceId) {
    if (!FREE_IDS.has(voiceId)) return null;
    if (sampleCache.has(voiceId)) return sampleCache.get(voiceId);
    const a = await synthesize(0, voiceId, SAMPLE_TEXT);
    sampleCache.set(voiceId, a); return a;
  }
  // sync: for chat commands (premium list from cache; refreshed in the background)
  function commandFor(uid, raw) {
    const m = /^!([a-z0-9]{2,30})(?:\s+([\s\S]+))?$/i.exec(String(raw || '').trim()); if (!m || !m[2]) return null;
    const p = store.getProfile(uid); const cfg = voiceCfg(p); if (!cfg.chat_cmds) return null;
    const c = elCache.get(uid); if (!c || Date.now() - c.at > 10 * 60e3) elevenVoices(uid).catch(() => {});
    const on = new Set(cfg.voices);
    const all = [...FREE_VOICES, ...((c && c.voices) || [])];
    const v = all.find((x) => x.label.toLowerCase().replace(/[^a-z0-9]+/g, '') === m[1].toLowerCase());
    if (!v || !(on.has(v.id) || (String(v.id).startsWith('el:') && !cfg.voices.some((x) => x.startsWith('el:'))))) return null;
    return { voiceId: v.id, label: v.label, text: m[2].trim(), perm: cfg.chat_perm };
  }
  return { list, enabled, synthesize, sample, commandFor, forget: (uid) => elCache.delete(uid) };
}

// ---- media share links ----
// YouTube (watch / youtu.be / shorts / live) and Twitch clips. Returns { kind, id, start } or { error }.
function parseMediaUrl(raw, startRaw) {
  let u; try { u = new URL(String(raw || '').trim()); } catch { return { error: 'Paste a YouTube or Twitch clip link.' }; }
  if (u.protocol !== 'https:') return { error: 'Media links must start with https://' };
  const h = u.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  let start = Math.max(0, Math.min(36000, Math.floor(Number(startRaw) || 0)));
  const t = u.searchParams.get('t'); if (!startRaw && t && /^\d+s?$/.test(t)) start = parseInt(t, 10);
  let id = '';
  if (h === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (h === 'youtube.com' || h === 'music.youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v') || '';
    else { const m = /^\/(shorts|live|embed)\/([^/]+)/.exec(u.pathname); if (m) id = m[2]; }
  } else if (h === 'clips.twitch.tv' || h === 'twitch.tv') {
    const m = h === 'clips.twitch.tv' ? /^\/([A-Za-z0-9_-]{5,100})$/.exec(u.pathname) : /^\/[A-Za-z0-9_]{3,25}\/clip\/([A-Za-z0-9_-]{5,100})$/.exec(u.pathname);
    if (m) return { value: { kind: 'twitch_clip', id: m[1], start: 0 } };
    return { error: 'That Twitch link is not a clip.' };
  } else return { error: 'Only YouTube links and Twitch clips can be shared.' };
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return { error: 'That YouTube link has no video id.' };
  return { value: { kind: 'youtube', id, start } };
}
const mediaUrl = (m) => (m.kind === 'youtube' ? `https://www.youtube.com/watch?v=${m.id}${m.start ? '&t=' + m.start + 's' : ''}` : `https://clips.twitch.tv/${m.id}`);

module.exports = { FREE_VOICES, SAMPLE_TEXT, voiceCfg, validateVoiceCfg, createVoiceService, parseMediaUrl, mediaUrl, DEFAULT_CFG };
