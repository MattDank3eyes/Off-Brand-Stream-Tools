'use strict';
// Kick emote parsing. Kick puts emotes inline in chat `content` as [emote:<id>:<name>]
// (documented: https://docs.kick.com/events/event-types.md, "Chat Message"). The payload also has an
// `emotes` array with character positions, but parsing the inline tokens is simpler and does not depend on
// that array (it used to come back null: https://github.com/KickEngineering/KickDevDocs/issues/210).

const EMOTE_RE = /\[emote:(\d{1,20}):([^\]\s]{1,64})\]/g;

// UNDOCUMENTED: Kick does not document an emote image URL or an emotes endpoint
// (feature request: https://github.com/KickEngineering/KickDevDocs/issues/323). This CDN pattern is what
// Kick's own site and third-party tools use; it answered HTTP 200 in a live check on 2026-10-07.
const kickEmoteUrl = (id) => `https://files.kick.com/emotes/${encodeURIComponent(id)}/fullsize`;

function parseKickContent(content, max = 120) {
  const s = String(content == null ? '' : content);
  const out = [];
  let last = 0; let m;
  EMOTE_RE.lastIndex = 0;
  while ((m = EMOTE_RE.exec(s)) && out.length < max) {
    if (m.index > last) out.push({ type: 'text', text: s.slice(last, m.index) });
    out.push({ type: 'emote', name: m[2], url: kickEmoteUrl(m[1]), id: m[1] });
    last = m.index + m[0].length;
  }
  if (last < s.length && out.length < max) out.push({ type: 'text', text: s.slice(last) });
  // merge adjacent text fragments
  const merged = [];
  for (const f of out) {
    const prev = merged[merged.length - 1];
    if (f.type === 'text' && prev && prev.type === 'text') prev.text += f.text; else merged.push({ ...f });
  }
  return merged;
}

// Kick content with emote tokens replaced by their names (for plain-text uses such as logs or TTS).
const kickPlainText = (content) => String(content == null ? '' : content).replace(EMOTE_RE, (_, id, name) => name);

module.exports = { parseKickContent, kickPlainText, kickEmoteUrl, EMOTE_RE };
