'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, newUser, Client } = require('../testlib/helpers');

test('tip alert TTS server fallback: POST /overlay-tts/<token>', async () => {
  const app = await startApp();
  try {
    const A = await newUser(app, 'ottsuser');
    const tok = app.ctx.store.getUser(A.user.id).overlay_token;
    const c = new Client(app.url);
    assert.strictEqual((await c.post('/overlay-tts/' + 'x'.repeat(30), { json: { text: 'hi' } })).status, 404);
    assert.strictEqual((await c.post('/overlay-tts/' + tok, { form: { text: 'hi' } })).status, 415);
    assert.strictEqual((await c.post('/overlay-tts/' + tok, { json: { text: '  ' } })).status, 400);
    app.ctx.chat.alertSpeech = async (uid, text) => { assert.strictEqual(uid, A.user.id); assert.strictEqual(text, 'Ann tipped 5'); return '/chat-audio/' + tok + '/abcdefghij'; };
    const r = await c.post('/overlay-tts/' + tok, { json: { text: 'Ann tipped 5' } });
    assert.strictEqual(r.status, 200); assert.match(r.json().url, /^\/chat-audio\//);
  } finally { await app.close(); }
});
