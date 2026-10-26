const test = require('node:test'); const assert = require('node:assert'); const fs = require('fs'); const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '../public/static/style.css'), 'utf8');
const nav = fs.readFileSync(path.join(__dirname, '../public/static/nav.js'), 'utf8');
test('viewport-fit=cover on all page shells', () => {
  for (const f of ['views.js', 'popout.js', 'views-tips.js']) assert.match(fs.readFileSync(path.join(__dirname, '../src', f), 'utf8'), /viewport-fit=cover/, f);
});
test('mobile header has no backdrop-filter (would clip the fixed drawer)', () => {
  assert.match(css, /header\.site[^{]*\{[^}]*backdrop-filter:\s*none/);
});
test('drawer is fixed full-height above backdrop, uses dvh + safe areas', () => {
  assert.match(css, /\.site-nav[^{]*\{[^}]*position:\s*fixed/);
  assert.match(css, /100dvh/); assert.match(css, /safe-area-inset-bottom/);
});
test('tapping a drawer link closes it', () => { assert.match(nav, /nav-open/); assert.match(nav, /click/); });
