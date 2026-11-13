'use strict';
// Manual update check for a private GitHub prerelease. This module never installs,
// replaces, or restarts the app, and it never sends an access token.
const ALPHA_VERSION = '0.2.37';
const RELEASES_PAGE = 'https://github.com/MattDank3eyes/Off-Brand-Stream-Tools/releases';
const RELEASES_API = 'https://api.github.com/repos/MattDank3eyes/Off-Brand-Stream-Tools/releases?per_page=20';
const PUBLIC_OWNER = 'MattDank3eyes';
const PUBLIC_REPO = 'Off-Brand-Stream-Tools-Releases';
const PUBLIC_RELEASES_PAGE = `https://github.com/${PUBLIC_OWNER}/${PUBLIC_REPO}/releases`;
// Public GitHub provider. No token field. The app must not send Authorization.
const PUBLIC_FEED = Object.freeze({
  provider: 'github',
  owner: PUBLIC_OWNER,
  repo: PUBLIC_REPO,
});

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number(n));
  const pb = String(b).split('.').map((n) => Number(n));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function newerAlpha(releases, current) {
  let best = null;
  for (const rel of releases || []) {
    if (!rel || rel.draft) continue;
    const m = /^broadcaster-alpha-(\d+\.\d+\.\d+)$/.exec(rel.tag_name || '');
    if (!m) continue;
    if (!best || compareVersions(m[1], best.version) > 0) best = { version: m[1], tag: rel.tag_name, prerelease: !!rel.prerelease };
  }
  if (!best || compareVersions(best.version, current) <= 0) return null;
  return best;
}

async function checkForUpdate({ current = ALPHA_VERSION, live = false, fetchImpl = fetch } = {}) {
  if (live) {
    return {
      action: 'wait',
      current,
      page: RELEASES_PAGE,
      message: 'Stop the send before checking for updates. This app will not replace or restart itself during a send.',
    };
  }
  let res;
  try {
    res = await fetchImpl(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'off-brand-stream-tools' },
    });
  } catch {
    return manual(current, 'The releases list could not be reached. Open the releases page in a browser where you are signed in to GitHub. This app does not download or install an update.');
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    return manual(current, 'This repository is private, so this app cannot see new releases by itself. Open the releases page in a browser where you are signed in to GitHub, download the new Linux AppImage, and run that file. This app does not install it.');
  }
  if (res.status !== 200) {
    return manual(current, 'The releases list did not answer. Open the releases page in a browser where you are signed in to GitHub. This app does not download or install an update.');
  }
  let body;
  try { body = await res.json(); } catch { body = []; }
  const next = newerAlpha(Array.isArray(body) ? body : [], current);
  if (!next) {
    return {
      action: 'current',
      current,
      page: RELEASES_PAGE,
      message: `No newer broadcaster alpha was listed. This build is ${current}. This app does not install updates.`,
    };
  }
  return {
    action: 'manual',
    current,
    next: next.version,
    page: RELEASES_PAGE,
    message: `Broadcaster alpha ${next.version} is listed. Download that Linux AppImage from the releases page and run the new file. This app will not replace itself. Your settings stay in the profile folder, not in the AppImage.`,
  };
}

function manual(current, message) {
  return { action: 'manual', current, page: RELEASES_PAGE, message };
}

module.exports = {
  ALPHA_VERSION, RELEASES_PAGE, RELEASES_API, PUBLIC_OWNER, PUBLIC_REPO, PUBLIC_RELEASES_PAGE, PUBLIC_FEED,
  compareVersions, newerAlpha, checkForUpdate,
};
