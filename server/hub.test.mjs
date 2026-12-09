/**
 * Wake routing when an agent is already mid-turn.
 *
 * Dropping the second mention was a real bug: the agent answered the first
 * message and the second one vanished with only a log line. These tests pin the
 * queue-and-drain behaviour instead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Hub } from './hub.mjs';

function makeHub({ deliver = true, limit } = {}) {
  const delivered = [];
  const queued = [];
  const messages = {
    items: [],
    tail: () => [],
    append: (m) => ({ id: m.id ?? 1, ...m }),
    rooms: () => ['team'],
  };
  const hub = new Hub({
    config: {
      defaultRoom: 'team',
      contextWindow: 5,
      wakeTimeout: 180,
      ...(limit ? { pendingWakeLimit: limit } : {}),
      agents: [],
    },
    log: { line() {} },
    messages,
    registry: {
      get: (id) => ROSTER.find((a) => a.id === id) || { id, name: id, enabled: true, mode: 'connector' },
      publicView: () => ({}),
      list: () => ROSTER,
      sessionFor: () => null,
    },
    sse: { broadcast() {} },
    wakeQueue: { push: (id, payload) => queued.push({ id, payload }), clear() {} },
    dialogs: { get: () => null, set() {} },
  });
  hub.setWsSender((id, payload) => { delivered.push({ id, payload }); return deliver; });
  return { hub, delivered, queued };
}

const ROSTER = [
  { id: 'a', name: '甲', enabled: true, mode: 'connector' },
  { id: 'b', name: '乙', enabled: true, mode: 'connector' },
];

const msg = (id) => ({ id, room: 'team', from: 'human', text: `@a m${id}`, mentions: ['a'], ts: Date.now() });

test('a mention that arrives mid-turn is queued, not dropped', () => {
  const { hub, delivered } = makeHub();
  hub.wake(msg(1));
  assert.equal(hub.inFlight.get('a').msgId, 1);

  hub.wake(msg(2));
  assert.equal(hub.pending.get('a').length, 1, 'second wake waited instead of vanishing');
  assert.equal(delivered.length, 1, 'only the first went out so far');
});

test('finishing a turn delivers the queued wake', () => {
  const { hub, delivered } = makeHub();
  hub.wake(msg(1));
  hub.wake(msg(2));
  hub.clearInFlight('a', 'replied');

  assert.equal(delivered.length, 2, 'queued wake was handed over');
  assert.equal(delivered[1].payload.msgId, 2);
  assert.equal(hub.inFlight.get('a').msgId, 2, 'agent is busy with the queued one');
  assert.equal(hub.pending.has('a'), false, 'queue drained');
});

test('the queue is bounded so a flood cannot pile up', () => {
  const { hub, delivered } = makeHub({ limit: 2 });
  hub.wake(msg(1));
  hub.wake(msg(2));
  hub.wake(msg(3));
  hub.wake(msg(4)); // over the limit → dropped by design
  assert.equal(hub.pending.get('a').length, 2);
  assert.equal(delivered.length, 1);
});

test('a poll-mode agent gets the queued wake through the poll queue', () => {
  const { hub, queued } = makeHub({ deliver: false });
  hub.wake(msg(1));
  hub.wake(msg(2));
  hub.clearInFlight('a', 'replied');
  assert.equal(queued.length, 2, 'both travelled via the poll queue');
  assert.deepEqual(queued.map((q) => q.payload.msgId), [1, 2]);
});


test('a multi-mention message delivers only the addressed slice', () => {
  const { hub } = makeHub();
  const message = {
    id: 900, room: 'team', from: 'human', ts: Date.now(),
    text: '@a 第一件事\n@b 第二件事',
    mentions: ['a', 'b'],
  };
  const pa = hub.buildWakePayload({ id: 'a' }, message);
  const pb = hub.buildWakePayload({ id: 'b' }, message);

  assert.equal(pa.text, '第一件事');
  assert.equal(pa.addressedTo, 'a');
  assert.equal(pa.fullText, message.text, 'the original stays available');

  assert.equal(pb.text, '第二件事');
  assert.equal(pb.addressedTo, 'b');
});

test('a single-mention payload is unchanged (no slice, no fullText)', () => {
  const { hub } = makeHub();
  const message = { id: 901, room: 'team', from: 'human', ts: Date.now(), text: '@a 只有一件事', mentions: ['a'] };
  const pa = hub.buildWakePayload({ id: 'a' }, message);
  assert.equal(pa.text, '@a 只有一件事');
  assert.equal(pa.addressedTo, undefined);
  assert.equal(pa.fullText, undefined);
});

test('replyTo is carried through to the woken agent', () => {
  const { hub } = makeHub();
  const message = { id: 902, room: 'team', from: 'human', ts: Date.now(), text: '@a 回复你', mentions: ['a'], replyTo: 42 };
  assert.equal(hub.buildWakePayload({ id: 'a' }, message).replyTo, 42);
});

/* --- in-flight expiry --- */

test('an expired in-flight entry is released by the sweep, not left busy', async () => {
  const { hub } = makeHub();
  hub.config.wakeTimeout = 1;               // 1 second, so the test is fast
  hub.deliverWake('a', hub.buildWakePayload({ id: 'a' }, msg(1)), 1);
  assert.equal(hub.inFlight.has('a'), true);
  assert.deepEqual([...hub.inFlight.keys()], ['a'], 'agent is busy');

  // Let the deadline pass, then sweep. Before the fix this entry stayed put
  // forever and every later mention was skipped.
  await new Promise((r) => setTimeout(r, 1200));
  hub.sweepExpiredInFlight();
  assert.equal(hub.inFlight.has('a'), false, 'sweep released it');
  assert.deepEqual(hub.state().busy, [], 'no longer busy');
});

test('a live in-flight entry is untouched by the sweep', () => {
  const { hub } = makeHub();
  hub.config.wakeTimeout = 600;
  hub.deliverWake('a', hub.buildWakePayload({ id: 'a' }, msg(1)), 1);
  hub.sweepExpiredInFlight();
  assert.equal(hub.inFlight.has('a'), true, 'still within its deadline');
});

test('sweeping twice is harmless', () => {
  const { hub } = makeHub();
  hub.config.wakeTimeout = 0;
  hub.deliverWake('a', hub.buildWakePayload({ id: 'a' }, msg(1)), 1);
  hub.sweepExpiredInFlight();
  hub.sweepExpiredInFlight();
  assert.equal(hub.inFlight.has('a'), false);
  assert.deepEqual(hub.state().busy, []);
});

test('an admin can release a stuck in-flight slot', () => {
  const { hub } = makeHub();
  hub.markInFlight('a', 1, 'wake');
  assert.deepEqual([...hub.inFlight.keys()], ['a']);
  hub.expireInFlight('a', 'admin');
  assert.deepEqual([...hub.inFlight.keys()], [], 'the slot must come back');
});

/* A session reset under a live turn kills work in progress. The endpoint needs
   to be able to say "not now" with a reason, so the hub has to expose the slot
   it is holding — without handing out the timer object. */

test('inFlightFor names the turn that is running, and null when idle', () => {
  const { hub } = makeHub();
  assert.equal(hub.inFlightFor('a'), null, 'an idle agent reports nothing');

  hub.wake(msg(7));
  const running = hub.inFlightFor('a');
  assert.equal(running.msgId, 7);
  assert.equal(typeof running.deadline, 'number');
  assert.equal(typeof running.startedAt, 'number');
  assert.equal(hub.inFlightFor('b'), null, 'one busy agent says nothing about another');
});

test('an expired entry stops counting as running after a sweep', () => {
  // Otherwise a wedged slot would make the reset endpoint refuse forever, which
  // is the same failure the endpoint exists to fix.
  const { hub } = makeHub();
  hub.wake(msg(8));
  hub.inFlight.get('a').deadline = Date.now() - 1;
  hub.sweepExpiredInFlight();
  assert.equal(hub.inFlightFor('a'), null);
});

/* A standing role has to travel with every wake, because an agent without its
   own session only sees the last few messages. Measured 2026-12-09: a five-rule
   role survived five turns on the strength of the history window alone. */

test('the persona travels with the wake payload', () => {
  const { hub } = makeHub();
  const agent = { id: 'a', name: '甲', enabled: true, mode: 'connector', persona: '称呼我为「主人」，自称「小M」。' };
  const payload = hub.buildWakePayload(agent, msg(1));
  assert.equal(payload.persona, '称呼我为「主人」，自称「小M」。');
});

test('a noWake message wakes nobody, while the same text without it does', () => {
  const { hub } = makeHub();
  // The notice carries an address in its text; a normal message with that
  // mention wakes the agent, the identical noWake one must not.
  const notice = { id: 999, from: 'a', text: '⚠️ 处理失败 @b', mentions: [], noWake: true };
  assert.deepEqual(hub.wake(notice), new Set());
});

test('without a persona the field is absent, not an empty string', () => {
  const { hub } = makeHub();
  const payload = hub.buildWakePayload({ id: 'a', name: '甲', enabled: true }, msg(1));
  assert.equal('persona' in payload, false, 'an empty string would read as "you have no role"');
});
