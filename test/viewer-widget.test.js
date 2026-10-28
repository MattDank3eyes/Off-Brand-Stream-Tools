'use strict';
// Viewer count widget: combined total (Off-Brand logo) vs separate platform logos, horizontal/vertical layout.
const { test } = require('node:test');
const assert = require('node:assert');
const { startApp, newUser } = require('../testlib/helpers');
const { validateChatSettings, DEFAULTS, overlaySettings, merge } = require('../src/chat/settings');
const { viewerWidgetPreview } = require('../src/chat/views');

test('viewer widget settings: defaults combined/horizontal, validation, sent to overlays', () => {
  const d = merge(DEFAULTS, {});
  assert.deepStrictEqual(d.viewerWidget, { separate: false, layout: 'horizontal', showTotal: false });
  const v = validateChatSettings({ separate: '1', layout: 'vertical', show_total: '1' }, d, 'viewers');
  assert.deepStrictEqual(v.value.viewerWidget, { separate: true, layout: 'vertical', showTotal: true });
  assert.ok(validateChatSettings({ layout: 'diagonal' }, d, 'viewers').error);
  assert.deepStrictEqual(overlaySettings(v.value).viewerWidget, v.value.viewerWidget);
});

test('preview: combined uses the Off-Brand logo; separate lists platform logos A-Z', () => {
  const c = viewerWidgetPreview({ separate: false, layout: 'horizontal' });
  assert.match(c, /vw-horizontal/); assert.match(c, /src="\/static\/icon-192.png"/); assert.doesNotMatch(c, /pi-twitch/);
  const s = viewerWidgetPreview({ separate: true, layout: 'vertical', showTotal: false });
  assert.match(s, /vw-vertical/); assert.doesNotMatch(s, /icon-192/);
  const order = [...s.matchAll(/pi-([a-z]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(order, ['antislave', 'kick', 'rumble', 'tiktok', 'twitch', 'x', 'youtube']);
  assert.doesNotMatch(s, /vw-total/); assert.match(viewerWidgetPreview({ separate: true, layout: 'horizontal', showTotal: true }), /vw-total/);
});

test('Settings > Chat & TTS: toggle + layout persist per user; widget page loads its stylesheet', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'vwuser');
    let p = (await A.client.get('/settings/chat')).text;
    assert.match(p, /id="viewer-widget"/); assert.match(p, /name="separate"[^>]*role="switch"(?! checked)/); assert.match(p, /\?separate=1&amp;layout=vertical/);
    const r = await A.settings('/settings/chat', { section: 'viewers', separate: '1', layout: 'vertical' });
    assert.strictEqual(r.status, 303); assert.match(r.location, /saved=viewers/);
    p = (await A.client.get('/settings/chat')).text;
    assert.match(p, /name="separate" value="1" role="switch" checked/); assert.match(p, /<option value="vertical" selected/);
    assert.match(p, /vw-vertical/);
    assert.strictEqual((await A.settings('/settings/chat', { section: 'viewers', layout: 'zigzag' })).status, 400);
    const B = await newUser(app, 'vwother');
    assert.doesNotMatch((await B.client.get('/settings/chat')).text, /name="separate" value="1" role="switch" checked/, 'per user');
    const w = await A.client.get(`/widget/viewers/${A.user.overlay_token}?separate=1&layout=horizontal`);
    assert.strictEqual(w.status, 200); assert.match(w.text, /viewer-widget\.css/);
  } finally { await app.close(); }
});
