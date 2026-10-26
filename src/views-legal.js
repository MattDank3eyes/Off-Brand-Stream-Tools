'use strict';
// Public legal pages (Google OAuth verification: privacy policy + terms must be public and linked from the site).
const { layout } = require('./views');
const CONTACT = 'Mattdanknetwork@outlook.com';
const UPDATED = 'October 25, 2026';
const mail = `<a href="mailto:${CONTACT}">${CONTACT}</a>`;
const wrap = (title, user, body) => layout({ title, user, body: `<article class="card legal"><h1>${title}</h1><p class="muted">Last updated ${UPDATED}</p>${body}</article>` });

function privacyPage(user) {
  return wrap('Privacy Policy', user, `
<p>Off-Brand Stream Tools ("we", "the app") gives live streamers alerts, a combined chat, text-to-speech, overlays and a tip page. This policy explains what data the app accesses, why, and how you control it.</p>
<h2>Data we collect</h2>
<ul><li><b>Your account:</b> username, email address and a salted password hash (or the platform account you signed in with).</li>
<li><b>Profile and settings</b> you enter: display name, channel links, overlay, alert and voice settings.</li>
<li><b>Tips:</b> amount, tipper name and message, and payment status. Card details are handled by Stripe or PayPal and never reach our servers.</li></ul>
<h2>Connected platforms and what we access</h2>
<ul><li><b>YouTube (Google):</b> with your consent we request the read-only scope <code>https://www.googleapis.com/auth/youtube.readonly</code>. We use it only to find your current live broadcast and read its live chat messages and viewer count, so they appear in your combined chat, TTS and overlays. We never post, upload, edit or delete anything on YouTube.</li>
<li><b>Twitch:</b> chat, follows, subs, bits and viewer count for your channel.</li>
<li><b>Kick:</b> chat, follows, subs, gifts and KICKs via Kick's official API and webhooks; optional moderation (delete/ban) only if you grant it. Public chat and live status can also be read by username without logging in.</li>
<li><b>Rumble:</b> your private Live Stream API key, used only to read your live status, chat, rants, followers and subs.</li>
<li><b>X:</b> only your public username is stored; no X account data is accessed.</li>
<li><b>Stripe and PayPal:</b> account identifiers needed to route tips to your own account.</li></ul>
<h2>Google API Services User Data Policy</h2>
<p>Off-Brand Stream Tools' use and transfer of information received from Google APIs to any other app will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener noreferrer">Google API Services User Data Policy</a>, including the Limited Use requirements. Google user data is used only to provide the user-facing features described above; it is not sold, not used for advertising, not used to train AI models, and not read by humans except with your explicit consent, for security, or as required by law.</p>
<h2>How data is stored and protected</h2>
<ul><li>Data is stored on our hosting provider (Railway) in the United States, over HTTPS only.</li>
<li>OAuth tokens and API keys are encrypted at rest with AES-256-GCM and are never shown again in full.</li>
<li>Chat messages are processed in memory to display them live and are not kept as a long-term archive.</li></ul>
<h2>Sharing</h2>
<p>We do not sell or rent your data. It is shared only with the platforms you connect (to make them work), with payment processors to complete tips, and when required by law.</p>
<h2>Your choices and deletion</h2>
<ul><li>Disconnect any platform at any time in Settings; its tokens are deleted immediately. You can also revoke Google access at <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener noreferrer">myaccount.google.com/permissions</a>.</li>
<li>To delete your account and all associated data, email ${mail}. We complete deletion within 30 days.</li></ul>
<h2>Children</h2><p>The app is not intended for anyone under 13.</p>
<h2>Changes and contact</h2><p>We will post changes on this page. Questions: ${mail}.</p>
<p><a href="/terms">Terms of Service</a></p>`);
}

function termsPage(user, feePct = 0) {
  return wrap('Terms of Service', user, `
<p>By using Off-Brand Stream Tools you agree to these terms.</p>
<h2>The service</h2><p>The app provides streaming tools (alerts, combined chat, TTS, overlays, tip pages). Features depend on third-party platforms (YouTube, Twitch, Kick, Rumble, X, Stripe, PayPal) and may change or stop working when those platforms change.</p>
<h2>Your account</h2><p>You are responsible for your account, for keeping your password and API keys safe, and for following the terms of every platform you connect, including the <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener noreferrer">YouTube Terms of Service</a>.</p>
<h2>Acceptable use</h2><p>Do not use the app for unlawful content, harassment, fraud, spam, or to abuse or overload the app or connected platforms.</p>
<h2>Tips and payments</h2><p>Tips are voluntary gifts paid directly to the streamer's own Stripe or PayPal account and are generally non-refundable. We are not a party to those payments.</p>
${feePct > 0 ? `<h2>Platform service fee</h2><p>Card tips made through <b>Connect with Stripe</b> carry a platform service fee of ${Number(feePct)}% of the tip amount, which goes to Off-Brand Stream Tools to run the service. The tipper may choose to cover it so the streamer receives the full tip; otherwise it is deducted from the tip. The fee is not refunded when a streamer refunds a tip. Tips via PayPal, a streamer's own Stripe keys or external payment links carry no platform fee.</p>` : ''}
<h2>Privacy</h2><p>See our <a href="/privacy">Privacy Policy</a>.</p>
<h2>Disclaimer and liability</h2><p>The service is provided "as is" without warranties. To the extent permitted by law, we are not liable for indirect or consequential damages, lost tips or lost revenue.</p>
<h2>Termination</h2><p>You may stop using the app at any time and request deletion at ${mail}. We may suspend accounts that break these terms.</p>
<h2>Contact</h2><p>${mail}</p>`);
}
module.exports = { privacyPage, termsPage };
