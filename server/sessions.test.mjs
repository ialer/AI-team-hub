/**
 * Sessions are keyed by (agent, scope).
 *
 * The failure this prevents, measured 2026-12-09: the operator talking to
 * ningwei and ATH waking ningwei for a task both tried to write one dsh
 * session. One blocked until the message expired; the other failed with
 * "already owned by an active write handle". The agent looked unresponsive
 * while it was in fact being asked two things at once.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SessionStore, taskScope } from './sessions.mjs';

const fresh = () => new SessionStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-')) });

test('scope names are stable', () => {
  assert.equal(taskScope(null), 'main');
  assert.equal(taskScope('tsk_1'), 'task:tsk_1');
});

test('the operator thread and a task thread get different sessions', () => {
  const s = fresh();
  s.set('ningwei', 'main', 'session-main');
  s.set('ningwei', taskScope('tsk_a'), 'session-a');
  assert.equal(s.get('ningwei', 'main'), 'session-main');
  assert.equal(s.get('ningwei', taskScope('tsk_a')), 'session-a');
  assert.notEqual(s.get('ningwei', 'main'), s.get('ningwei', taskScope('tsk_a')));
});

test('two tasks do not share a session', () => {
  const s = fresh();
  s.set('ningwei', taskScope('tsk_a'), 'session-a');
  s.set('ningwei', taskScope('tsk_b'), 'session-b');
  assert.equal(s.get('ningwei', taskScope('tsk_a')), 'session-a');
  assert.equal(s.get('ningwei', taskScope('tsk_b')), 'session-b');
});

test('an unknown scope reads as "start a new conversation"', () => {
  const s = fresh();
  s.set('ningwei', 'main', 'session-main');
  assert.equal(s.get('ningwei', taskScope('tsk_never')), null);
});

test('the old flat file is read as the operator thread', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ ningwei: 'session-legacy' }));
  const s = new SessionStore({ dataDir: dir });
  assert.equal(s.get('ningwei', 'main'), 'session-legacy', 'history must not be lost to a format change');
  assert.equal(s.get('ningwei', taskScope('tsk_x')), null);
});

test('reset drops one scope and leaves the others alone', () => {
  const s = fresh();
  s.set('ningwei', 'main', 'session-main');
  s.set('ningwei', taskScope('tsk_a'), 'session-a');
  const dropped = s.reset('ningwei', taskScope('tsk_a'));
  assert.equal(dropped, 'session-a');
  assert.equal(s.get('ningwei', taskScope('tsk_a')), null);
  assert.equal(s.get('ningwei', 'main'), 'session-main', 'reset is scoped, not a wipe');
});

test('reset on an empty scope reports nothing dropped', () => {
  const s = fresh();
  assert.equal(s.reset('ningwei', 'main'), null);
});

test('sessions survive a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  const a = new SessionStore({ dataDir: dir });
  a.set('ningwei', taskScope('tsk_a'), 'session-a');
  const b = new SessionStore({ dataDir: dir });
  assert.equal(b.get('ningwei', taskScope('tsk_a')), 'session-a');
});

test('finished task threads are released', () => {
  const s = fresh();
  s.set('ningwei', 'main', 'session-main');
  s.set('ningwei', taskScope('tsk_live'), 'session-live');
  s.set('ningwei', taskScope('tsk_done'), 'session-done');
  const dropped = s.releaseFinished((id) => id === 'tsk_live');
  assert.equal(dropped, 1);
  assert.equal(s.get('ningwei', taskScope('tsk_done')), null);
  assert.equal(s.get('ningwei', taskScope('tsk_live')), 'session-live');
  assert.equal(s.get('ningwei', 'main'), 'session-main', 'the operator thread is never released');
});

test('only the most recent task threads are kept', () => {
  const s = fresh();
  for (let i = 0; i < 45; i++) s.set('ningwei', taskScope('tsk_' + i), 'session-' + i);
  const kept = s.list('ningwei').filter((x) => x.scope.startsWith('task:'));
  assert.ok(kept.length <= 40, 'kept ' + kept.length);
  assert.equal(s.get('ningwei', taskScope('tsk_44')), 'session-44', 'newest survives');
});
