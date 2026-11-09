'use strict';
// Copy a built AppImage onto the public releases repo. The token is read from
// PUBLIC_RELEASES_TOKEN and is never written into the app or the release body.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OWNER = 'MattDank3eyes';
const REPO = 'Off-Brand-Stream-Tools-Releases';
const VERSION = process.env.ALPHA_VERSION || '0.2.8';
const TAG = `broadcaster-alpha-${VERSION}`;

const CLICKS = `
The public releases repo or its token is not ready. Matt has to do these clicks. Nothing here sends a token from the app.

1. Open https://github.com/new
   Owner: MattDank3eyes
   Repository name: Off-Brand-Stream-Tools-Releases
   Public
   Add a README
   Do not add a .gitignore or a license. Do not push this private repo's source.

2. Open https://github.com/settings/personal-access-tokens/new
   Resource owner: MattDank3eyes
   Repository access: Only select repositories → Off-Brand-Stream-Tools-Releases
   Permissions: Contents → Read and write. Leave every other permission at No access.
   Generate the token and copy it. Do not paste it into the app, a log, or this private repo's files.

3. Open https://github.com/MattDank3eyes/Off-Brand-Stream-Tools/settings/secrets/actions
   New repository secret
   Name: PUBLIC_RELEASES_TOKEN
   Value: that token

4. On the failed Actions run for this tag, click Re-run failed jobs.
`;

function fail(message) {
  console.error(message);
  console.error(CLICKS);
  process.exit(1);
}

async function gh(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'off-brand-stream-tools-release',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const err = new Error(`${res.status} ${url}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function sha512(file) {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}

function latestYml(fileName, filePath) {
  const hash = sha512(filePath);
  const size = fs.statSync(filePath).size;
  const date = new Date().toISOString();
  return [
    `version: ${VERSION}`,
    'files:',
    `  - url: ${fileName}`,
    `    sha512: ${hash}`,
    `    size: ${size}`,
    `path: ${fileName}`,
    `sha512: ${hash}`,
    `releaseDate: '${date}'`,
    '',
  ].join('\n');
}

function readme(fileName) {
  return `# Off-Brand Stream Tools releases

Linux x86_64 AppImages only. This repository has no source code.

Current file: [${fileName}](https://github.com/${OWNER}/${REPO}/releases/download/${TAG}/${fileName})

The release also has \`SHA256SUMS\` and \`latest-linux.yml\`. The desktop app checks this public repository for updates and does not use a GitHub token.

Older alphas remain on the private repository. They are not deleted by this page.
`;
}

async function main() {
  const token = process.env.PUBLIC_RELEASES_TOKEN || '';
  if (!token) fail('PUBLIC_RELEASES_TOKEN is empty.');
  const dir = process.argv[2] || 'dist';
  const appImage = fs.readdirSync(dir).find((name) => name.endsWith('.AppImage'));
  if (!appImage) fail(`No AppImage in ${dir}.`);
  const appPath = path.join(dir, appImage);
  const yml = latestYml(appImage, appPath);
  const sums = crypto.createHash('sha256').update(fs.readFileSync(appPath)).digest('hex') + '  ' + appImage + '\n';
  fs.writeFileSync(path.join(dir, 'latest-linux.yml'), yml);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sums);

  let release;
  try {
    release = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/releases`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: TAG,
        name: `Broadcaster alpha ${VERSION}`,
        prerelease: true,
        body: `Linux x86_64 AppImage ${VERSION}. No source code is in this repository. SHA256SUMS is next to the file.`,
      }),
    });
  } catch (e) {
    if (e.status === 404) fail(`https://github.com/${OWNER}/${REPO} was not found.`);
    if (e.status === 422) {
      release = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`, token);
    } else {
      fail(`Creating the public release failed (${e.status || ''} ${e.message}).`);
    }
  }

  for (const name of [appImage, 'latest-linux.yml', 'SHA256SUMS']) {
    const existing = (release.assets || []).find((asset) => asset.name === name);
    if (existing) {
      await gh(existing.url, token, { method: 'DELETE' }).catch(() => {});
    }
    const bytes = fs.readFileSync(path.join(dir, name));
    await gh(`https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    console.log('uploaded', name);
  }

  const readmeBody = Buffer.from(readme(appImage)).toString('base64');
  let sha;
  try {
    const current = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/contents/README.md`, token);
    sha = current.sha;
  } catch (e) {
    if (e.status !== 404) fail(`Reading the public README failed (${e.status}).`);
  }
  await gh(`https://api.github.com/repos/${OWNER}/${REPO}/contents/README.md`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Point the download at alpha ${VERSION}`,
      content: readmeBody,
      sha,
    }),
  });
  console.log('public release ready', `https://github.com/${OWNER}/${REPO}/releases/tag/${TAG}`);
}

main().catch((e) => fail(e && e.message ? e.message : String(e)));
