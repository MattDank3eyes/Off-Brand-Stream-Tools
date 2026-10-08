'use strict';
// Build id = short content hash of the browser assets (public/static/* + public/sw.js). It changes on every deploy that
// changes any JS/CSS, even without a version bump. Used for ?v= cache busting on /static/ URLs and the service worker
// cache name, so an installed app (PWA) never runs stale JS/CSS against new pages.
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const PUB = path.join(__dirname, '..', 'public');
function compute() {
  const h = crypto.createHash('sha256');
  const files = fs.readdirSync(path.join(PUB, 'static')).sort().map((f) => path.join(PUB, 'static', f)).concat(path.join(PUB, 'sw.js'));
  for (const f of files) { try { if (fs.statSync(f).isFile()) { h.update(path.basename(f)); h.update(fs.readFileSync(f)); } } catch { /* ignore */ } }
  return h.digest('hex').slice(0, 12);
}
const BUILD_ID = /^[A-Za-z0-9._-]{4,40}$/.test(process.env.BUILD_ID || '') ? process.env.BUILD_ID : compute();
// add ?v=<build> to every /static/ src/href in server-rendered HTML
const versionAssets = (html) => (typeof html === 'string' ? html.replace(/((?:src|href)=")\/static\/([A-Za-z0-9._-]+)"/g, `$1/static/$2?v=${BUILD_ID}"`) : html);
module.exports = { BUILD_ID, versionAssets };
