/**
 * Protocol negotiation: a legacy client must be untouched, a modern client must
 * get an answer, and an unsupported version must fail loudly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PROTO, SUPPORTED, readProto, negotiate, buildManifest } from './proto.mjs';

function req(header) {
  return { headers: header === undefined ? {} : { 'x-ath-proto': header } };
}

test('a client that says nothing is left alone', () => {
  const asked = readProto(req());
  assert.equal(asked, null);
  assert.deepEqual(negotiate(asked), { ok: true, proto: null });
});

test('an empty header counts as saying nothing', () => {
  assert.equal(readProto(req('')), null);
  assert.equal(readProto(req('   ')), null);
});

test('a supported version is accepted and echoed', () => {
  const asked = readProto(req(String(PROTO)));
  assert.equal(asked, PROTO);
  assert.deepEqual(negotiate(asked), { ok: true, proto: PROTO });
});

test('an unsupported version is refused, never silently downgraded', () => {
  const asked = readProto(req(String(PROTO + 1)));
  const result = negotiate(asked);
  assert.equal(result.ok, false);
  assert.equal(result.proto, null, 'a refused request must not name a version');
  assert.equal(result.requested, PROTO + 1);
});

test('garbage in the header is refused rather than coerced', () => {
  for (const bad of ['one', '1.5', 'v1', '1x']) {
    const asked = readProto(req(bad));
    assert.ok(Number.isNaN(asked), `expected NaN for ${JSON.stringify(bad)}`);
    assert.equal(negotiate(asked).ok, false);
  }
});

test('zero is a real answer: refused, not treated as absent', () => {
  const asked = readProto(req('0'));
  assert.equal(asked, 0);
  assert.equal(negotiate(asked).ok, false);
});

test('the supported list is frozen and contains the current version', () => {
  assert.ok(Object.isFrozen(SUPPORTED));
  assert.ok(SUPPORTED.includes(PROTO));
  assert.equal(SUPPORTED[0], PROTO);
});

test('manifest describes the wire, the transports, the endpoints and the limits', () => {
  const m = buildManifest({
    version: '9.9.9',
    pollTimeout: 50,
    streamIdleTimeout: 60,
    contextWindow: 10,
    wakeTimeout: 180,
  });
  assert.equal(m.ok, true);
  assert.equal(m.name, 'ai-team-hub');
  assert.equal(m.version, '9.9.9');
  assert.equal(m.proto, PROTO);
  assert.deepEqual(m.protos, [PROTO]);
  assert.deepEqual(m.transports, { poll: true, sse: true, ws: true });
  for (const group of ['meta', 'human', 'agent', 'contract', 'media', 'admin']) {
    assert.ok(m.endpoints[group], `missing endpoint group ${group}`);
  }
  assert.equal(m.endpoints.agent.poll, '/api/agent/poll');
  assert.equal(m.endpoints.meta.manifest, '/api/manifest');
  assert.deepEqual(m.limits, {
    bodyBytes: 1_000_000,
    pollTimeoutSec: 50,
    streamIdleTimeoutSec: 60,
    contextWindow: 10,
    wakeTimeoutSec: 180,
    sessionTokenBudget: 0,
  });
});

test('manifest carries no secret and no agent state', () => {
  const m = buildManifest({
    version: '1.0.0',
    adminToken: 'should-not-appear',
    agents: [{ id: 'a', token: 'nope' }],
    pollTimeout: 1, streamIdleTimeout: 1, contextWindow: 1, wakeTimeout: 1,
  });
  const text = JSON.stringify(m);
  assert.ok(!text.includes('should-not-appear'));
  assert.ok(!text.includes('nope'));
  // A key named exactly "token" is the thing that must never appear.
  // "sessionTokenBudget" is a number the panel shows, not a credential.
  assert.ok(!/"token"\s*:/i.test(text), 'no token field should be published');
});

/* ── discoverability: a client must learn about features with no endpoint ── */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

test('the scheduler is discoverable from the manifest alone', () => {
  const m = buildManifest({ version: '1.0.0', pollTimeout: 1, streamIdleTimeout: 1, contextWindow: 1, wakeTimeout: 1 });
  assert.equal(m.features.scheduler, true);
  assert.equal(m.scheduler.configuredIn, 'data/scheduler.json');
  assert.match(m.scheduler.cron, /five fields/);
  assert.deepEqual(m.scheduler.callbacks, ['message', 'surface', 'webhook', 'chain']);
  // A rule that runs long is skipped, not stacked — worth knowing before
  // writing one.
  assert.match(m.scheduler.note, /at most once per minute/);
});

test('the worktree convention is discoverable, including that the name is not a path', () => {
  const m = buildManifest({ version: '1.0.0', pollTimeout: 1, streamIdleTimeout: 1, contextWindow: 1, wakeTimeout: 1 });
  assert.equal(m.features.worktree, true);
  assert.equal(m.worktree.publishedName, 'the agent id');
  assert.equal(m.worktree.connectorPath, '~/.ath/worktrees/<agentId>');
  // The wrong assumption cost two agents a full day of being offline.
  assert.match(m.worktree.note, /absolute path/);
  assert.equal(m.endpoints.meta.worktree, '/api/worktree');
});

test('every document the manifest points at actually exists', () => {
  const m = buildManifest({ version: '1.0.0', pollTimeout: 1, streamIdleTimeout: 1, contextWindow: 1, wakeTimeout: 1 });

  const referenced = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.explained === 'string') referenced.push(node.explained);
    for (const v of Object.values(node)) walk(v);
  };
  walk(m);

  assert.ok(referenced.length >= 2, 'scheduler and worktree both document themselves');
  for (const rel of referenced) {
    const target = fileURLToPath(new URL('../' + rel, import.meta.url));
    assert.ok(fs.existsSync(target), `manifest points at a missing doc: ${rel}`);
  }
});

test('the worktree entry states where it does not apply', () => {
  const m = buildManifest({ version: '1.0.0', pollTimeout: 1, streamIdleTimeout: 1, contextWindow: 1, wakeTimeout: 1 });
  // Someone will otherwise "fix" this by making the hub send a path again.
  assert.match(m.worktree.doesNotApplyTo, /docker exec/);
  assert.match(m.worktree.doesNotApplyTo, /isolation boundary/);
});
