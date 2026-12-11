/**
 * Which build is the agent actually running?
 *
 * A connector keeps the code it was started with: a release reaches it only when
 * someone restarts the process. Measured 2026-12-12 an agent stayed on a
 * two-day-old contract, and the only way to notice was to SSH into its machine
 * and compare git hashes by hand. The hub now records the hash and the start
 * time the connector reports, so a stale process is visible from /api/state.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentRegistry } from './registry.mjs';

const make = () => new AgentRegistry([{ id: 'a', name: '甲' }], { adminToken: 'x' });

test('the connector build travels with presence and out to the state view', () => {
  const reg = make();
  reg.markSeen('a', {
    online: true,
    connector: { head: 'dbbadb5', startedAt: 1796800000000 },
  });
  const view = reg.publicView();
  assert.equal(view.a.connector.head, 'dbbadb5');
  assert.equal(view.a.connector.startedAt, 1796800000000);
});

test('an agent that never reported a build says null, not a guess', () => {
  // Older connectors send no `connector` field. Saying null lets the panel show
  // "version unknown" instead of implying the process is current.
  const reg = make();
  reg.markSeen('a', { online: true });
  assert.equal(reg.publicView().a.connector, null);
});

test('a later hello without a build keeps what was reported before', () => {
  // The reconnect path calls hello with session data only; losing the version
  // there would make a healthy agent look unknown after every hub restart.
  const reg = make();
  reg.markSeen('a', { online: true, connector: { head: 'abc1234', startedAt: 1 } });
  reg.markSeen('a', { online: true, sessionId: 's-1' });
  assert.equal(reg.publicView().a.connector.head, 'abc1234');
});
