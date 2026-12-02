/**
 * What a wake tells an agent about where it is and what it is working on.
 *
 * Measured 2026-12-02: ningyao answered yy's message by repeating yy's own plan
 * ("I will ask ningyao"), because yy's long narrative sat in the room-window
 * context and looked like the current task. In the same thread yy announced
 * "ATH unreachable" while replying inside ATH.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Hub } from './hub.mjs';

const ROSTER = [
  { id: 'a', name: 'A', enabled: true, mode: 'connector' },
  { id: 'b', name: 'B', enabled: true, mode: 'connector' },
];

function makeHub({ contextWindow = 10 } = {}) {
  const store = new Map();
  let nextId = 1;
  const messages = {
    items: [],
    tail: (room, n) => messages.items.filter((m) => m.room === room).slice(-n),
    all: () => messages.items.slice(),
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
    config: { defaultRoom: 'team', contextWindow, wakeTimeout: 180, agents: [] },
    log: { line() {} },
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
  hub.setWsSender(() => true);
  return { hub, messages };
}

test('the payload carries the task id', () => {
  const { hub } = makeHub();
  const msg = { id: 1, room: 'team', from: 'human', ts: 1, text: 'go', mentions: ['a'], taskId: 'tsk_t4' };
  assert.equal(hub.buildWakePayload({ id: 'a' }, msg).taskId, 'tsk_t4');
});

test('a message without a task has no task id, not undefined-as-string', () => {
  const { hub } = makeHub();
  const msg = { id: 1, room: 'team', from: 'human', ts: 1, text: 'go', mentions: ['a'] };
  assert.equal(hub.buildWakePayload({ id: 'a' }, msg).taskId, undefined);
});

test('the payload names the channel so the agent knows where it is', () => {
  const { hub } = makeHub();
  const msg = { id: 1, room: 'team', from: 'human', ts: 1, text: 'go', mentions: ['a'] };
  assert.equal(hub.buildWakePayload({ id: 'a' }, msg).channel, 'ath');
});

test('a task thread supplies only that task as context', () => {
  const { hub, messages } = makeHub();
  // Noise from another conversation fills the room window.
  for (let i = 0; i < 8; i++) {
    messages.append({ room: 'team', from: 'b', text: 'noise ' + i, mentions: [], taskId: 'other' });
  }
  const step1 = messages.append({ room: 'team', from: 'human', text: 'T4: 申请权限', mentions: [], taskId: 'tsk_t4' });
  const step2 = messages.append({ room: 'team', from: 'a', text: 'T4: 已发公钥', mentions: ['b'], taskId: 'tsk_t4' });

  const payload = hub.buildWakePayload({ id: 'b' }, step2);
  const texts = payload.context.map((m) => m.text);
  assert.deepEqual(texts, ['T4: 申请权限']);
  assert.ok(!texts.some((t) => t.startsWith('noise')), 'room noise must not leak into a task thread');
  assert.equal(payload.context[0].id, step1.id);
});

test('the message being answered is not repeated inside its own context', () => {
  const { hub, messages } = makeHub();
  messages.append({ room: 'team', from: 'human', text: 'first', mentions: [], taskId: 't1' });
  const cur = messages.append({ room: 'team', from: 'human', text: 'second', mentions: ['a'], taskId: 't1' });
  const payload = hub.buildWakePayload({ id: 'a' }, cur);
  assert.ok(!payload.context.some((m) => m.id === cur.id));
});

test('a message with no task still gets the room window', () => {
  const { hub, messages } = makeHub();
  messages.append({ room: 'team', from: 'b', text: 'earlier', mentions: [] });
  const cur = messages.append({ room: 'team', from: 'human', text: 'now', mentions: ['a'] });
  const payload = hub.buildWakePayload({ id: 'a' }, cur);
  assert.deepEqual(payload.context.map((m) => m.text), ['earlier']);
});

test('context entries carry their task id so the agent can tell threads apart', () => {
  const { hub, messages } = makeHub();
  messages.append({ room: 'team', from: 'b', text: 'x', mentions: [], taskId: 't1' });
  const cur = messages.append({ room: 'team', from: 'human', text: 'y', mentions: ['a'], taskId: 't1' });
  const payload = hub.buildWakePayload({ id: 'a' }, cur);
  assert.equal(payload.context[0].taskId, 't1');
});
