/**
 * The wake queue's second job: not losing a wake when nobody was listening.
 *
 * Measured 2026-12-09: the hub was rebuilt, one agent's socket came back 48
 * seconds later, and a message addressed to it in that gap was stored, marked
 * in-flight, queued — and never delivered, because a WebSocket agent never
 * polls and retention drops the queue after five minutes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { WakeQueue } from './transport.mjs';

test('a wake pushed while nobody is waiting stays for the next reader', async () => {
  const q = new WakeQueue();
  q.push('a', { msgId: 1 });
  const got = await q.wait('a', 10);
  assert.equal(got.length, 1);
  assert.equal(got[0].msgId, 1);
  assert.equal(q.sizeFor('a'), 0, 'a delivered wake is not replayed');
});

test('drain returns everything pending and empties the slot', () => {
  const q = new WakeQueue();
  q.push('a', { msgId: 1 });
  q.push('a', { msgId: 2 });
  q.push('b', { msgId: 3 });

  const mine = q.drain('a');
  assert.deepEqual(mine.map((p) => p.msgId), [1, 2], 'in arrival order');
  assert.equal(q.sizeFor('a'), 0);
  assert.equal(q.sizeFor('b'), 1, 'another agent is untouched');
  assert.deepEqual(q.drain('a'), [], 'a second drain has nothing to hand over');
});

test('drain drops what retention already expired', () => {
  // Replaying "@agent do X" an hour late is worse than dropping it; the queue
  // already prunes, and drain must not resurrect an expired item.
  const q = new WakeQueue({ retentionMs: 50 });
  q.push('a', { msgId: 1 });
  const stale = (q.pending.get('a') || []).map((x) => ({ ...x, at: Date.now() - 1000 }));
  q.pending.set('a', stale);
  assert.deepEqual(q.drain('a'), []);
});

test('a waiter and drain do not both receive the same wake', async () => {
  const q = new WakeQueue();
  const waiting = q.wait('a', 1000);
  q.push('a', { msgId: 7 });
  const first = await waiting;
  assert.equal(first.length, 1);
  assert.deepEqual(q.drain('a'), [], 'the waiter already took it');
});
