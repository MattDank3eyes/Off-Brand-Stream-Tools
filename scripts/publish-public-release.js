'use strict';
// Copy a built AppImage onto the public releases repo. The token is read from
// PUBLIC_RELEASES_TOKEN and is never written into the app, the logs, or the release body.
// The workflow GITHUB_TOKEN is not used here. It cannot publish to another repository.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OWNER = 'Shard-Works-Studios';
const REPO = 'Off-Brand-Stream-Tools-Releases';
const VERSION = process.env.ALPHA_VERSION || '0.2.9';
const TAG = `broadcaster-alpha-${VERSION}`;

const CLICKS = `
The public releases repo or its token is not ready. Matt has to do these clicks. Nothing here sends a token from the app.

1. Open https://github.com/new
   Owner: Shard-Works-Studios
   Repository name: Off-Brand-Stream-Tools-Releases
   Public
   Add a README
   Do not add a .gitignore or a license. Do not push this private repo's source.

2. Open https://github.com/settings/personal-access-tokens/new
   Resource owner: Shard-Works-Studios
   Repository access: Only select repositories → Off-Brand-Stream-Tools-Releases
   Permissions: Contents → Read and write. Leave every other permission at No access.
   Generate the token and copy it. Do not paste it into the app, a log, or this private repo's files.

3. Open https://github.com/MattDank3eyes/Off-Brand-Stream-Tools/settings/secrets/actions
   New repository secret
   Name: PUBLIC_RELEASES_TOKEN
   Value: that token

4. On the failed Actions run for this tag, click Re-run failed jobs.
`;

function fail(message, options = {}) {
  console.error(message);
  if (options.clicks) console.error(CLICKS);
  process.exit(1);
}

function tokenKind(token) {
  if (token.startsWith('github_pat_')) return 'fine-grained';
  if (token.startsWith('ghp_')) return 'classic';
  if (token.startsWith('ghs_')) return 'actions';
  return 'other';
}

function readToken(env) {
  const token = String((env && env.PUBLIC_RELEASES_TOKEN) || '').trim();
  const actions = String((env && env.GITHUB_TOKEN) || '').trim();
  if (!token) return { error: 'PUBLIC_RELEASES_TOKEN is empty.' };
  if (token.startsWith('ghs_') || (actions && token === actions)) {
    return {
      error: 'PUBLIC_RELEASES_TOKEN is the workflow GITHUB_TOKEN. That token cannot create a release on another repository.',
    };
  }
  return { token, kind: tokenKind(token) };
}

function repoIsEmpty(status, body) {
  const message = body && typeof body === 'object' && body.message ? String(body.message) : '';
  return (status === 409 || status === 404) && /empty/i.test(message);
}

function publicReleaseBody({ tag, version, branch }) {
  if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch) || /^[0-9a-f]{7,40}$/i.test(branch)) {
    throw new Error('target_commitish must be the public repository branch name, not a commit SHA');
  }
  return {
    tag_name: tag,
    target_commitish: branch,
    name: `Broadcaster alpha ${version}`,
    prerelease: true,
    make_latest: 'false',
    body: `Linux x86_64 AppImage ${version}. No source code is in this repository. SHA256SUMS is next to the file.`,
  };
}

function describeApiError(err) {
  const body = err && err.body;
  const message = body && typeof body === 'object' && body.message ? body.message : (err && err.message) || '';
  const errors = body && typeof body === 'object' && body.errors ? ` ${JSON.stringify(body.errors)}` : '';
  const accepted = err && err.acceptedPermissions ? ` X-Accepted-GitHub-Permissions: ${err.acceptedPermissions}` : '';
  return `${err && err.status ? err.status : ''} ${message}${errors}${accepted}`.replace(/\s+/g, ' ').trim();
}

function explainDenied(err) {
  const described = describeApiError(err);
  if (!err || err.status !== 403) return described;
  return `${described}. A POST /releases with an empty body returns 422 before GitHub checks permissions, so that result does not show Contents write. This token needs Contents: Read and write on ${OWNER}/${REPO}.`;
}

function readmeContentsRequest({ branch, content, fileSha }) {
  const body = {
    message: 'Add the public releases README',
    content: Buffer.from(content).toString('base64'),
    branch,
  };
  if (fileSha) body.sha = fileSha;
  return body;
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
    err.acceptedPermissions = res.headers.get('x-accepted-github-permissions') || '';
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
  const fileLink = fileName
    ? `[${fileName}](https://github.com/${OWNER}/${REPO}/releases/download/${TAG}/${fileName})`
    : 'the AppImage on the release for this version';
  return `# Off-Brand Stream Tools releases

Linux x86_64 AppImages only. This repository has no source code.

Current file: ${fileLink}

The release also has \`SHA256SUMS\` and \`latest-linux.yml\`. The desktop app checks this public repository for updates and does not use a GitHub token.

Older alphas remain on the private repository. They are not deleted by this page.
`;
}

async function latestCommit(token, branch) {
  try {
    const commits = await gh(
      `https://api.github.com/repos/${OWNER}/${REPO}/commits?sha=${encodeURIComponent(branch)}&per_page=1`,
      token,
    );
    return Array.isArray(commits) && commits[0] ? commits[0].sha : null;
  } catch (e) {
    if (repoIsEmpty(e.status, e.body)) return null;
    throw e;
  }
}

async function ensureReadmeCommit(token, branch, fileName) {
  const existing = await latestCommit(token, branch);
  if (existing) {
    console.log(`Public branch ${branch} already has commit ${existing}.`);
    return existing;
  }
  // The Git data API returns 409 "Git Repository is empty" until the first commit exists.
  // PUT /contents/README.md creates that commit on an empty repository.
  console.log(`Public repo ${OWNER}/${REPO} has no commit on ${branch}. Creating README.md with the Contents API.`);
  const created = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/contents/README.md`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(readmeContentsRequest({ branch, content: readme(fileName) })),
  });
  const sha = created && created.commit && created.commit.sha;
  if (!sha) fail('The public README commit did not return a SHA.');
  console.log(`Created the public README commit ${sha} on ${branch}.`);
  return sha;
}

async function ensureTag(token, tag, sha) {
  try {
    await gh(`https://api.github.com/repos/${OWNER}/${REPO}/git/ref/tags/${tag}`, token);
    console.log(`Public tag ${tag} already exists.`);
  } catch (e) {
    if (e.status !== 404) throw e;
    await gh(`https://api.github.com/repos/${OWNER}/${REPO}/git/refs`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: `refs/tags/${tag}`, sha }),
    });
    console.log(`Created public tag ${tag} at ${sha}.`);
  }
}

async function main() {
  const read = readToken(process.env);
  if (read.error) fail(read.error, { clicks: true });
  const token = read.token;
  console.log(`Publishing ${TAG} with the ${read.kind} PUBLIC_RELEASES_TOKEN. The workflow GITHUB_TOKEN is not sent.`);
  const dir = process.argv[2] || 'dist';
  const appImage = fs.readdirSync(dir).find((name) => name.endsWith('.AppImage'));
  if (!appImage) fail(`No AppImage in ${dir}.`);
  const appPath = path.join(dir, appImage);
  const yml = latestYml(appImage, appPath);
  const sums = crypto.createHash('sha256').update(fs.readFileSync(appPath)).digest('hex') + '  ' + appImage + '\n';
  fs.writeFileSync(path.join(dir, 'latest-linux.yml'), yml);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sums);

  let repo;
  try {
    repo = await gh(`https://api.github.com/repos/${OWNER}/${REPO}`, token);
  } catch (e) {
    if (e.status === 404) fail(`https://github.com/${OWNER}/${REPO} was not found.`, { clicks: true });
    fail(`Reading the public repo failed (${explainDenied(e)}).`);
  }
  const branch = repo.default_branch;
  if (!branch) fail('The public repo did not report a default branch.');
  let sha;
  try {
    sha = await ensureReadmeCommit(token, branch, appImage);
  } catch (e) {
    fail(`Creating the public README commit failed (${explainDenied(e)}).`);
  }
  try {
    await ensureTag(token, TAG, sha);
  } catch (e) {
    fail(`Creating the public tag failed (${explainDenied(e)}). The tag points at the public branch ${branch}, not a private commit.`);
  }

  let release;
  try {
    release = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/releases`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(publicReleaseBody({ tag: TAG, version: VERSION, branch })),
    });
  } catch (e) {
    if (e.status === 422) {
      try {
        release = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`, token);
      } catch (again) {
        fail(`The public release was not created (${explainDenied(e)}). Reading it also failed (${explainDenied(again)}).`);
      }
    } else {
      fail(`Creating the public release failed (${explainDenied(e)}). target_commitish is the public branch ${branch}.`);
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
  let fileSha;
  try {
    const current = await gh(`https://api.github.com/repos/${OWNER}/${REPO}/contents/README.md?ref=${encodeURIComponent(branch)}`, token);
    fileSha = current.sha;
  } catch (e) {
    if (e.status !== 404) fail(`Reading the public README failed (${explainDenied(e)}).`);
  }
  try {
    await gh(`https://api.github.com/repos/${OWNER}/${REPO}/contents/README.md`, token, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `Point the download at alpha ${VERSION}`,
        content: readmeBody,
        sha: fileSha,
        branch,
      }),
    });
  } catch (e) {
    const described = describeApiError(e);
    const same = e.status === 422 && /identical/i.test(described);
    if (!same) console.error(`Public README was not updated (${explainDenied(e)}). The release assets were still uploaded.`);
  }
  console.log('public release ready', `https://github.com/${OWNER}/${REPO}/releases/tag/${TAG}`);
}

module.exports = {
  tokenKind,
  readToken,
  repoIsEmpty,
  publicReleaseBody,
  describeApiError,
  explainDenied,
  readmeContentsRequest,
};

if (require.main === module) {
  main().catch((e) => fail(describeApiError(e) || (e && e.message) || String(e)));
}
