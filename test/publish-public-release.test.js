'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  readToken,
  repoIsEmpty,
  publicReleaseBody,
  describeApiError,
  readmeContentsRequest,
} = require('../scripts/publish-public-release');

test('the public publish token is trimmed and is not the workflow token', () => {
  assert.match(readToken({}).error, /empty/);
  assert.match(readToken({ PUBLIC_RELEASES_TOKEN: '   ' }).error, /empty/);
  assert.match(readToken({ PUBLIC_RELEASES_TOKEN: 'ghs_actions' }).error, /GITHUB_TOKEN/);
  assert.match(readToken({
    PUBLIC_RELEASES_TOKEN: 'github_pat_real',
    GITHUB_TOKEN: 'github_pat_real',
  }).error, /GITHUB_TOKEN/);
  const read = readToken({
    PUBLIC_RELEASES_TOKEN: '  github_pat_real\n',
    GITHUB_TOKEN: 'ghs_workflow',
  });
  assert.strictEqual(read.token, 'github_pat_real');
  assert.strictEqual(read.kind, 'fine-grained');
});

test('an empty public repo is recognized, and the release targets its branch', () => {
  assert.strictEqual(repoIsEmpty(409, { message: 'Git Repository is empty.' }), true);
  assert.strictEqual(repoIsEmpty(404, { message: 'This repository is empty.' }), true);
  assert.strictEqual(repoIsEmpty(404, { message: 'Not Found' }), false);
  assert.strictEqual(repoIsEmpty(403, { message: 'Resource not accessible by personal access token' }), false);

  const body = publicReleaseBody({ tag: 'broadcaster-alpha-0.2.8', version: '0.2.8', branch: 'main' });
  assert.strictEqual(body.target_commitish, 'main');
  assert.strictEqual(body.tag_name, 'broadcaster-alpha-0.2.8');
  assert.strictEqual(body.prerelease, true);
  assert.strictEqual(body.make_latest, 'false');
  assert.throws(
    () => publicReleaseBody({ tag: 'broadcaster-alpha-0.2.8', version: '0.2.8', branch: '89c238ddd1685ef04eaeb667aa1167d51f415566' }),
    /not a commit SHA/,
  );
});

test('an empty public repo is filled with PUT contents README.md', () => {
  const body = readmeContentsRequest({ branch: 'main', content: '# Off-Brand Stream Tools releases\n' });
  assert.strictEqual(body.branch, 'main');
  assert.strictEqual(body.message, 'Add the public releases README');
  assert.strictEqual(Buffer.from(body.content, 'base64').toString(), '# Off-Brand Stream Tools releases\n');
  assert.strictEqual(body.sha, undefined);
  assert.strictEqual(body.target_commitish, undefined);
});

test('a failed GitHub response is described without the token', () => {
  const text = describeApiError({
    status: 403,
    message: '403 https://api.github.com/repos/Shard-Works-Studios/Off-Brand-Stream-Tools-Releases/releases',
    body: { message: 'Resource not accessible by personal access token', documentation_url: 'https://docs.github.com/rest' },
    acceptedPermissions: 'contents=write; contents=write,workflows=write',
  });
  assert.match(text, /403 Resource not accessible by personal access token/);
  assert.match(text, /contents=write,workflows=write/);
  assert.doesNotMatch(text, /github_pat_|Bearer /);
});

test('the public publish owner is Shard-Works-Studios', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/publish-public-release.js'), 'utf8');
  assert.match(src, /const OWNER = 'Shard-Works-Studios'/);
  assert.doesNotMatch(src, /Shardscape-Studio/);
});

test('the publish job sends PUBLIC_RELEASES_TOKEN and not the workflow token', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/broadcaster-linux-prerelease.yml'), 'utf8');
  const step = workflow.slice(workflow.indexOf('Publish binaries to the public releases repo'));
  assert.match(step, /PUBLIC_RELEASES_TOKEN: \$\{\{ secrets\.PUBLIC_RELEASES_TOKEN \}\}/);
  assert.doesNotMatch(step, /PUBLIC_RELEASES_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(step, /GITHUB_TOKEN: ''/);
});
