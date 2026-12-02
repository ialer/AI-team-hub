/**
 * Replying is addressing.
 *
 * Measured in production (message 640): ningyao answered yy's message through
 * the reply button, wrote no @, and yy never heard it. The reply was stored and
 * quoted — it just woke nobody, because wake() only ever read mentions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Hub } from './hub.mjs';

const ROSTER = [
  { id: 'a', name: 'A', enabled: true, mode: 'connector' },
  { id: 'b', name: 'B', enabled: true, mode: 'connector' },
];

function makeHub({ maxReplyWakeDepth } = {}) {
  const delivered = [];
  const log = [];
  const store = new Map();
  let nextId = 1;

  const messages = {
    items: [],
    tail: () => [],
    append: (m) => {
      const msg = { id: nextId++, ts: Date.now(), ...m };
      store.set(msg.id, msg);
      messages.items.push(msg);
      return msg;
    },
    find: (id) => store.get(Number(id)) || null,
    rooms: () => ['team'],
  };

  const hub = new Hub({
    config: {
      defaultRoom: 'team',
      contextWindow: 5,
      wakeTimeout: 180,
      ...(maxReplyWakeDepth !== undefined ? { maxReplyWakeDepth } : {}),
      agents: [],
    },
    log: { line: (m) => log.push(m) },
    messages,
    registry: {
      get: (id) => ROSTER.find((r) => r.id === id) || null,
      publicView: () => ({}),
      list: () => ROSTER,
      sessionFor: () => null,
    },
    sse: { broadcast() {} },
    wakeQueue: { push() {}, clear() {} },
    dialogs: { get: () => null, set() {} },
  });
  hub.setWsSender((id, payload) => { delivered.push({ id, payload }); return true; });
  return { hub, delivered, log, store, messages };
}

/** Seed a message without going through say(), so no wake fires. */
function seed(messages, fields) {
  return messages.append(fields);
}

test('say() keeps the reply target instead of dropping it', () => {
  const { hub, messages } = makeHub();
  const parent = seed(messages, { room: 'team', from: 'b', text: 'hello', mentions: [] });
  const m = hub.say({ room: 'team', from: 'human', text: 'answer', replyTo: parent.id });
  assert.equal(m.replyTo, parent.id);
});

test('replying to an agent wakes it without any @', () => {
  const { hub, delivered, messages } = makeHub();
  const parent = seed(messages, { room: 'team', from: 'b', text: 'yy?', mentions: [] });
  hub.say({ room: 'team', from: 'a', text: '收到', replyTo: parent.id });
  assert.deepEqual(delivered.map((d) => d.id), ['b']);
});

test('replying to a human wakes nobody', () => {
  const { hub, delivered, messages } = makeHub();
  const parent = seed(messages, { room: 'team', from: 'human', text: 'do it', mentions: [] });
  hub.say({ room: 'team', from: 'a', text: 'done', replyTo: parent.id });
  assert.deepEqual(delivered.map((d) => d.id), []);
});

test('replying to yourself does not wake you', () => {
  const { hub, delivered, messages } = makeHub();
  const parent = seed(messages, { room: 'team', from: 'a', text: 'note', mentions: [] });
  hub.say({ room: 'team', from: 'a', text: 'more', replyTo: parent.id });
  assert.deepEqual(delivered.map((d) => d.id), []);
});

test('a mention and a reply target are the same wake, not two', () => {
  const { hub, delivered, messages } = makeHub();
  const parent = seed(messages, { room: 'team', from: 'b', text: 'q', mentions: [] });
  hub.say({ room: 'team', from: 'a', text: '@b 收到', replyTo: parent.id });
  assert.deepEqual(delivered.map((d) => d.id), ['b']);
});

test('an unknown reply target is ignored rather than throwing', () => {
  const { hub, delivered } = makeHub();
  hub.say({ room: 'team', from: 'a', text: 'x', replyTo: 9999 });
  assert.deepEqual(delivered.map((d) => d.id), []);
});

test('a two-agent ping-pong stops at the depth limit', () => {
  const { hub, delivered, messages } = makeHub({ maxReplyWakeDepth: 2 });
  let parent = seed(messages, { room: 'team', from: 'b', text: 'start', mentions: [] });
  // hop 1: a -> b  (depth 1, wakes b)
  const m1 = hub.say({ room: 'team', from: 'a', text: 'r1', replyTo: parent.id });
  // hop 2: b -> a  (depth 2, wakes a)
  const m2 = hub.say({ room: 'team', from: 'b', text: 'r2', replyTo: m1.id });
  // hop 3: a -> b  (depth 3 > 2, no wake)
  hub.say({ room: 'team', from: 'a', text: 'r3', replyTo: m2.id });
  assert.deepEqual(delivered.map((d) => d.id), ['b', 'a']);
});

test('a self-referencing chain terminates instead of spinning', () => {
  const { hub, messages } = makeHub();
  const m = seed(messages, { room: 'team', from: 'a', text: 'loop', mentions: [] });
  m.replyTo = m.id;
  assert.ok(hub.replyDepth(m) <= 50);
});
test('a human turn resets the depth, so a long thread keeps waking', () => {
  const { hub, delivered, messages } = makeHub({ maxReplyWakeDepth: 2 });
  // A long history behind the human turn must not count against the budget.
  let old = seed(messages, { room: 'team', from: 'a', text: 'old1', mentions: [] });
  old = hub.say({ room: 'team', from: 'b', text: 'old2', replyTo: old.id });
  old = hub.say({ room: 'team', from: 'a', text: 'old3', replyTo: old.id });
  const humanTurn = seed(messages, { room: 'team', from: 'human', text: 'go', mentions: [] });
  // The seeding above woke both agents, which marks them in flight; a busy
  // agent is queued rather than delivered, so clear that before measuring.
  hub.clearInFlight('a', 'test');
  hub.clearInFlight('b', 'test');
  delivered.length = 0;

  // a answers the human (nobody wakes), then the agents take two hops.
  // Those hops must be counted from the human turn, not from the thread root.
  const m1 = hub.say({ room: 'team', from: 'a', text: 'r1', replyTo: humanTurn.id });
  const m2 = hub.say({ room: 'team', from: 'b', text: 'r2', replyTo: m1.id });
  hub.say({ room: 'team', from: 'a', text: 'r3', replyTo: m2.id });
  assert.deepEqual(delivered.map((d) => d.id), ['a', 'b']);
  assert.ok(m1.id > 0 && m2.id > 0);
});