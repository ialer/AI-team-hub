/**
 * Feedback for the agent's next turn.
 *
 * A rule check that only answers the HTTP caller is invisible to the agent:
 * the connector gets a 200 with a warning and drops it. The hub now keeps that
 * warning and attaches it to the next wake, so the agent learns about its
 * over-long reply while working on the next thing — not through a second reply
 * to the message that triggered it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FeedbackStore, formatFeedback } from './feedback.mjs';
import { Hub } from './hub.mjs';

const makeStore = () => new FeedbackStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ath-fb-')) });

test('a warning is delivered once and then cleared', () => {
  const s = makeStore();
  s.put('a', [{ rule: 'reply-length', why: '太长' }]);
  const first = s.take('a');
  assert.equal(first.length, 1);
  assert.equal(first[0].rule, 'reply-length');
  assert.deepEqual(s.take('a'), [], 'not replayed on the next turn');
});

test('warnings are kept per agent', () => {
  const s = makeStore();
  s.put('a', [{ rule: 'r1', why: 'A 的问题' }]);
  s.put('b', [{ rule: 'r2', why: 'B 的问题' }]);
  assert.equal(s.take('a')[0].why, 'A 的问题');
  assert.equal(s.take('b')[0].why, 'B 的问题');
});

test('the queue is bounded, and the newest warnings survive', () => {
  const s = makeStore();
  for (let i = 0; i < 9; i++) s.put('a', [{ rule: 'r' + i, why: '第 ' + i + ' 次' }]);
  const got = s.take('a');
  assert.equal(got.length, 5);
  assert.equal(got[0].rule, 'r4', 'oldest dropped first');
  assert.equal(got[4].rule, 'r8');
});

test('an empty warning list changes nothing', () => {
  const s = makeStore();
  assert.equal(s.put('a', []), 0);
  assert.deepEqual(s.peek('a'), []);
});

test('formatFeedback is empty when there is nothing to say', () => {
  assert.equal(formatFeedback([]), '');
  assert.equal(formatFeedback(null), '');
});

test('formatFeedback is plain text the agent can act on', () => {
  const text = formatFeedback([{ rule: 'reply-length', why: '单条回复 1749 字，超过 1500 字' }]);
  assert.match(text, /上一次回复被规则提醒/);
  assert.match(text, /单条回复 1749 字/);
  assert.match(text, /下一条请按这个改/);
});

/* ── the hub attaches it to the next wake, not to the current reply ── */

test('buildWakePayload takes feedback from the store and empties it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-fb-hub-'));
  const feedback = new FeedbackStore({ dataDir: dir });
  feedback.put('a', [{ rule: 'reply-length', why: '太长' }]);
  const hub = new Hub({
    config: { defaultRoom: 'team', contextWindow: 5, wakeTimeout: 180, agents: [] },
    log: { line() {} },
    messages: { items: [], tail: () => [], append: (m) => ({ id: 1, ...m }), rooms: () => ['team'] },
    registry: { get: () => ({ id: 'a', name: '甲' }), publicView: () => ({}), list: () => [], sessionFor: () => null },
    sse: { broadcast() {} },
    wakeQueue: { push() {}, clear() {} },
    dialogs: { get: () => null, set() {} },
    feedback,
  });
  const payload = hub.buildWakePayload({ id: 'a', name: '甲' }, { id: 9, room: 'team', from: 'human', text: '@a 下一件事', mentions: ['a'], ts: Date.now() });
  assert.equal(payload.feedback.length, 1);
  assert.equal(payload.feedback[0].rule, 'reply-length');
  assert.deepEqual(feedback.take('a'), [], 'consumed by that wake');
});
