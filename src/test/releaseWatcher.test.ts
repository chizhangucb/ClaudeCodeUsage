// Tests for the release-version comparison used by the self-updater. isNewer is
// pure (no vscode import — it lives in releaseVersion.ts), so it runs under
// node:test against the compiled output.

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { isNewer, parseVersion } from '../releaseVersion';

test('isNewer: patch bump', () => {
  assert.equal(isNewer('2.2.10', '2.2.9'), true);
  assert.equal(isNewer('2.2.9', '2.2.10'), false);
});

test('isNewer: numeric (not lexical) patch comparison', () => {
  // Lexical string compare would call "2.2.9" > "2.2.10" — guard against that.
  assert.equal(isNewer('2.2.100', '2.2.99'), true);
});

test('isNewer: minor and major bumps', () => {
  assert.equal(isNewer('2.3.0', '2.2.99'), true);
  assert.equal(isNewer('3.0.0', '2.99.99'), true);
  assert.equal(isNewer('2.2.0', '2.3.0'), false);
});

test('isNewer: equal versions are not newer', () => {
  assert.equal(isNewer('2.2.1', '2.2.1'), false);
});

test('isNewer: tolerates a leading v and pre-release suffix', () => {
  assert.equal(isNewer('v2.2.2', '2.2.1'), true);
  assert.equal(isNewer('2.3.0-rc.1', '2.2.9'), true);
  // pre-release suffix is dropped, so these compare equal (not newer)
  assert.equal(isNewer('2.2.1-beta', '2.2.1'), false);
});

test('parseVersion: garbage components become 0', () => {
  assert.deepEqual(parseVersion('2.x.3'), [2, 0, 3]);
  assert.deepEqual(parseVersion(''), [0, 0, 0]);
  assert.deepEqual(parseVersion('v10.20.30'), [10, 20, 30]);
});
