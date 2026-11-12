'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { categoryChoices, buildStreamUpdate } = require('../desktop/broadcast/stream-form');

const root = path.join(__dirname, '..');

test('studio scripts can share a page without a const collision', () => {
  const files = [
    'desktop/broadcast/scene-list.js',
    'desktop/broadcast/stream-form.js',
    'desktop/preview-draw.js',
    'desktop/broadcast/widgets.js',
    'desktop/broadcast/studio-bus.js',
    'desktop/scene-edit.js',
    'desktop/broadcaster-renderer.js',
  ];
  const src = files.map((file) => fs.readFileSync(path.join(root, file), 'utf8')).join('\n;\n');
  assert.doesNotThrow(() => new Function(src));
  const page = fs.readFileSync(path.join(root, 'src/routes/pages.js'), 'utf8');
  assert.match(page, /id="choose-card">Choose Display</);
  const renderer = fs.readFileSync(path.join(root, 'desktop/broadcaster-renderer.js'), 'utf8');
  assert.match(renderer, /function openDisplayPicker/);
  assert.match(renderer, /beginDesktopPick\('screen'\)/);
  assert.match(renderer, /selectCaptureCard/);
  assert.match(renderer, /aria-pressed', 'false'/);
});

test('Just Chatting and World of Warcraft show choices when a platform can search', () => {
  const chatting = categoryChoices({
    query: 'Just Chatting',
    connected: { twitch: true, kick: true, youtube: false },
    results: {
      twitch: [{ id: '509658', name: 'Just Chatting' }],
      kick: [{ id: '15', name: 'Just Chatting' }],
    },
  });
  assert.deepStrictEqual(chatting.items.map((row) => row.name + ' · ' + row.platform), [
    'Just Chatting · kick',
    'Just Chatting · twitch',
  ]);
  assert.equal(chatting.note, '');
  const wow = categoryChoices({
    query: 'World of Warcraft',
    connected: { twitch: true, kick: false, youtube: true },
    results: {
      twitch: [{ id: '18122', name: 'World of Warcraft' }, { id: '29452', name: 'World of Warcraft: Classic' }],
      youtube: [{ id: '20', name: 'Gaming' }],
    },
  });
  assert.equal(wow.items.length, 3);
  assert.equal(wow.items[0].name, 'World of Warcraft');
  assert.equal(wow.items[2].platform, 'youtube');
  const picked = { twitch: { id: wow.items[0].id, name: wow.items[0].name } };
  const body = buildStreamUpdate({
    title: 'Raid night',
    game: 'World of Warcraft',
    picked,
    connected: { twitch: true, kick: true, youtube: true, rumble: true },
  });
  assert.equal(body.category.twitch.id, '18122');
  assert.deepStrictEqual(body.game, { name: 'World of Warcraft' });
  assert.ok(body.platforms.includes('youtube'));
  assert.ok(body.platforms.includes('rumble'));
});

test('a category search with no connected writer explains that instead of an empty list', () => {
  const none = categoryChoices({
    query: 'Just Chatting',
    connected: { twitch: false, kick: false, youtube: false, rumble: true },
    results: {},
  });
  assert.deepStrictEqual(none.items, []);
  assert.match(none.note, /Connect Kick, Twitch, or YouTube/);
  assert.match(none.note, /Rumble and X/);
  const missed = categoryChoices({
    query: 'World of Warcraft',
    connected: { twitch: true },
    results: { twitch: [] },
  });
  assert.match(missed.note, /No category matched/);
  assert.deepStrictEqual(categoryChoices({ query: 'W', connected: { twitch: true }, results: {} }).items, []);
});
