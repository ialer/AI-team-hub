/**
 * Tasks hold the state a conversation cannot.
 *
 * Two rules, both from one incident (T4 access, 2026-12-02):
 *   - a reply is not a delivery
 *   - an agent's opinion of its own work is not evidence
 *
 * State names are A2A's, so a client that speaks A2A does not learn a second
 * vocabulary. Only a passing accept command reaches 'completed'.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TaskStore, STATUSES } from './tasks.mjs';
import { Hub } from './hub.mjs';

function newTasks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  return new TaskStore({ dataDir: dir });
}

test('the state vocabulary is A2A\'s, not an invention', () => {
  assert.deepEqual(STATUSES, [
    'submitted', 'working', 'input-required',
    'completed', 'failed', 'canceled', 'rejected',
  ]);
});

test('an older record is read onto the current vocabulary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([
    { id: 't1', title: 'old', status: 'todo' },
    { id: 't2', title: 'old', status: 'doing' },
    { id: 't3', title: 'old', status: 'awaiting' },
    { id: 't4', title: 'old', status: 'done' },
  ]));
  const tasks = new TaskStore({ dataDir: dir });
  assert.equal(tasks.get('t1').status, 'submitted');
  assert.equal(tasks.get('t2').status, 'working');
  assert.equal(tasks.get('t3').status, 'input-required');
  assert.equal(tasks.get('t4').status, 'completed');
});

test('a task with a wait starts input-required, not working', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  assert.equal(t.status, 'input-required');
});

/* ── the core rule: speaking is not delivering ── */

test('the waiting party speaking does NOT complete the task', () => {
  const tasks = newTasks();
  const t = tasks.create({
    title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy', waitingFor: 'SSH',
    accept: { cmd: 'ssh host', by: 'yy' },
  });
  const p = tasks.progressFrom(t.id, 'ningyao');
  assert.ok(p, 'the waiter is told there was a reply');
  assert.equal(p.waiter, 'yy');
  const after = tasks.get(t.id);
  assert.notEqual(after.status, 'completed', 'a reply must not finish the task');
  assert.equal(after.status, 'working');
  assert.equal(after.waitingOn, null);
});

test('a reply from someone else changes nothing', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  assert.equal(tasks.progressFrom(t.id, 'ningxi'), null);
  assert.equal(tasks.get(t.id).waitingOn, 'ningyao');
});

/* ── accept is the only path to completed ── */

test('a passing accept completes the task and records the evidence', () => {
  const tasks = newTasks();
  const t = tasks.create({
    title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy',
    accept: { cmd: 'ssh host hostname', by: 'yy' },
  });
  const out = tasks.verify(t.id, { by: 'yy', ok: true, exitCode: 0, output: 't4-node' });
  assert.equal(out.task.status, 'completed');
  assert.equal(out.task.attempts.length, 1);
  assert.equal(out.task.attempts[0].exitCode, 0);
  assert.equal(out.task.attempts[0].output, 't4-node');
});

test('a failing accept does not complete, and keeps the failure as evidence', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', accept: { cmd: 'ssh host', by: 'yy' } });
  const out = tasks.verify(t.id, { by: 'yy', ok: false, exitCode: 255, output: 'kex_exchange_identification: Connection closed' });
  assert.equal(out.task.status, 'working', 'still fixable, not a failure of the task');
  assert.equal(out.task.attempts[0].exitCode, 255);
  assert.match(out.task.attempts[0].output, /kex/);
});

test('only the last three attempts are kept', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', accept: { cmd: 'ssh' } });
  for (let i = 0; i < 5; i++) tasks.verify(t.id, { by: 'yy', ok: false, exitCode: i });
  assert.equal(tasks.get(t.id).attempts.length, 3);
  assert.equal(tasks.get(t.id).attempts[2].exitCode, 4, 'newest retained');
});

test('verifying a task with no accept command is refused', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'no accept' });
  assert.throws(() => tasks.verify(t.id, { ok: true }), /no accept/);
});

/* ── artifacts are task outputs, not chat text ── */

test('an artifact starts unverified and is verified by a passing accept', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', accept: { cmd: 'ssh' } });
  tasks.addArtifact(t.id, { name: '连接信息', kind: 'note', uri: 'note://t4', addedBy: 'ningyao' });
  assert.equal(tasks.get(t.id).artifacts[0].verified, false, 'delivered is not verified');

  tasks.verify(t.id, { by: 'yy', ok: true, exitCode: 0 });
  assert.equal(tasks.get(t.id).artifacts[0].verified, true);
});

test('a failing accept leaves the artifact unverified', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', accept: { cmd: 'ssh' } });
  tasks.addArtifact(t.id, { name: '连接信息', addedBy: 'ningyao' });
  tasks.verify(t.id, { by: 'yy', ok: false, exitCode: 255 });
  assert.equal(tasks.get(t.id).artifacts[0].verified, false);
});

test('an artifact needs a name or a uri', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'x' });
  assert.throws(() => tasks.addArtifact(t.id, {}), /name or a uri/);
});

test('the panel line shows how much of the delivery is verified', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', owner: 'ningyao', waitingOn: 'ningyao', accept: { cmd: 'ssh' } });
  tasks.addArtifact(t.id, { name: 'a' });
  tasks.addArtifact(t.id, { name: 'b' });
  const meta = tasks.meta(tasks.get(t.id));
  assert.match(meta, /产物 0\/2 已验证/);
});

/* ── unchanged behaviour ── */

test('a task needs a title; unknown statuses are refused', () => {
  const tasks = newTasks();
  assert.throws(() => tasks.create({ title: '   ' }), /title/);
  const t = tasks.create({ title: 'x' });
  assert.throws(() => tasks.update(t.id, { status: 'whatever' }), /bad status/);
});

test('an edit made outside the hub is picked up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  const tasks = new TaskStore({ dataDir: dir });
  const t = tasks.create({ title: 'mine' });
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  onDisk[0].title = 'edited elsewhere';
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(onDisk));
  tasks.create({ title: 'second' });
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  assert.equal(after.find((x) => x.id === t.id).title, 'edited elsewhere');
});

/* ── hub integration ── */

const ROSTER = [
  { id: 'yy', name: 'YY', enabled: true, mode: 'connector' },
  { id: 'ningyao', name: '宁瑶', enabled: true, mode: 'connector' },
];

function makeHub() {
  const delivered = [];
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
  const tasks = newTasks();
  const hub = new Hub({
    config: { defaultRoom: 'team', contextWindow: 10, wakeTimeout: 180, agents: ROSTER },
    log: { line() {} },
    messages,
    registry: {
      get: (id) => ROSTER.find((r) => r.id === id) || null,
      publicView: () => ({}),
      list: () => ROSTER,
      sessionFor: () => null,
      markSeen: () => {},
    },
    sse: { broadcast() {} },
    wakeQueue: { push() {}, clear() {} },
    dialogs: { get: () => null, set() {} },
    tasks,
  });
  hub.setWsSender((id, payload) => { delivered.push({ id, payload }); return true; });
  return { hub, delivered, messages, tasks };
}

test('a report wakes the waiter and says plainly that it is not proof', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({
    title: 'T4', requester: 'yy', owner: 'ningyao',
    waitingOn: 'ningyao', waitingBy: 'yy', waitingFor: 'SSH',
    accept: { cmd: 'ssh host', by: 'yy' },
  });
  const ask = messages.append({ room: 'team', from: 'human', text: '宁瑶 给 yy 开权限', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ssh 100.100.1.100 -p 22' });

  assert.deepEqual(delivered.map((d) => d.id), ['yy']);
  const p = delivered[0].payload;
  assert.equal(p.taskProgress.by, 'ningyao');
  assert.equal(p.taskProgress.settled, false, 'a reply is not a settlement');
  assert.equal(p.taskProgress.accept.cmd, 'ssh host', 'the waiter is told what to run');
  assert.notEqual(tasks.get(task.id).status, 'completed');
});

test('a reply that already reached the waiter does not wake it twice', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  const ask = messages.append({ room: 'team', from: 'yy', text: '请给 SSH', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ssh ...' });
  assert.equal(delivered.filter((d) => d.id === 'yy').length, 1, 'one message, one turn');
  assert.notEqual(tasks.get(task.id).status, 'completed');
});

test('the reply inherits the task it answers', () => {
  const { hub, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4' });
  const ask = messages.append({ room: 'team', from: 'human', text: 'go', mentions: ['ningyao'], taskId: task.id });
  const reply = hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ok' });
  assert.equal(reply.taskId, task.id);
});

/* ── echo suppression ──────────────────────────────────
   Measured 2026-12-03: six consecutive "待命" round-trips inside one task,
   zero progress. The hub now stops feeding that loop. */

function makeEchoHub({ limit = 3 } = {}) {
  const delivered = [];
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
    config: { defaultRoom: 'team', contextWindow: 10, wakeTimeout: 180, agents: ROSTER, maxAgentTurnsWithoutHuman: limit },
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
    tasks: null,
  });
  hub.setWsSender((id) => { delivered.push(id); return true; });
  hub.clearInFlight('yy', 'test');
  hub.clearInFlight('ningyao', 'test');
  return { hub, delivered, messages };
}

test('a ping-pong with no human is cut off at the limit', () => {
  const { hub, delivered, messages } = makeEchoHub({ limit: 3 });
  messages.append({ room: 'team', from: 'human', text: 'go', mentions: ['yy'], taskId: 'T1' });
  hub.clearInFlight('yy', 'test');
  hub.say({ room: 'team', from: 'yy', text: '@宁瑶 r1', taskId: 'T1' });
  hub.clearInFlight('ningyao', 'test');
  hub.say({ room: 'team', from: 'ningyao', text: '@yy r2', taskId: 'T1' });
  hub.clearInFlight('yy', 'test');
  hub.say({ room: 'team', from: 'yy', text: '@宁瑶 r3', taskId: 'T1' });
  hub.clearInFlight('ningyao', 'test');
  delivered.length = 0;
  // Turn 4 is past the limit of 3 agents turns since the human spoke.
  hub.say({ room: 'team', from: 'ningyao', text: '@yy r4', taskId: 'T1' });
  assert.deepEqual(delivered, [], 'the fourth turn is suppressed');
});

test('a human turn resets the echo count', () => {
  const { hub, delivered, messages } = makeEchoHub({ limit: 2 });
  hub.say({ room: 'team', from: 'human', text: '@yy go', taskId: 'T2' });
  hub.clearInFlight('yy', 'test');
  hub.say({ room: 'team', from: 'yy', text: '@宁瑶 r1', taskId: 'T2' });
  hub.clearInFlight('ningyao', 'test');
  hub.say({ room: 'team', from: 'ningyao', text: '@yy r2', taskId: 'T2' });
  hub.clearInFlight('yy', 'test');
  // A person steps in — the budget starts over.
  hub.say({ room: 'team', from: 'human', text: '@宁瑶 继续', taskId: 'T2' });
  hub.clearInFlight('ningyao', 'test');
  delivered.length = 0;
  hub.say({ room: 'team', from: 'ningyao', text: '@yy r3', taskId: 'T2' });
  assert.deepEqual(delivered, ['yy'], 'wakes again after the human turn');
});

test('a thread with no task is counted too (rule changed 2026-12-11)', () => {
  // Was: "no task, no budget". Measured 2026-12-11, three agents exchanged 78
  // messages that read "@someone" in a thread carrying no task id, because the
  // guard returned early on a missing task. The chain is the thread.
  const { hub, delivered, messages } = makeEchoHub({ limit: 1 });
  messages.append({ room: 'team', from: 'yy', text: 'a', mentions: [], });
  messages.append({ room: 'team', from: 'ningyao', text: 'b', mentions: [] });
  hub.clearInFlight('yy', 'test');
  hub.say({ room: 'team', from: 'yy', text: '@宁瑶 c' });
  assert.deepEqual(delivered, [], 'a thread with no task still spends the budget');
});

test('a single agent reply in a quiet room is not an echo', () => {
  // The count includes the message itself, so one reply is one turn: well
  // under the default limit of six.
  const { hub, delivered } = makeEchoHub({ limit: 6 });
  hub.clearInFlight('yy', 'test');
  hub.say({ room: 'team', from: 'yy', text: '@宁瑶 刚跑完，结果在工作台' });
  assert.deepEqual(delivered, ['ningyao']);
});

/* ── timestamps and staleness ────────────────────────── */

test('a record with no timestamps reads as unknown, not as 1970', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([
    { id: 't1', title: 'old', status: 'submitted' },
  ]));
  const tasks = new TaskStore({ dataDir: dir });
  const t = tasks.get('t1');
  assert.equal(t.createdAt, 0, 'unknown, not a fabricated date');
  assert.equal(t.updatedAt, 0);
});

test('an active task untouched past the limit is flagged in the panel line', () => {
  const tasks = newTasks();
  tasks.staleHours = 24;
  const t = tasks.create({ title: 'waiting forever', waitingOn: 'ningyao', waitingBy: 'yy' });
  // Backdate it by 30 hours.
  tasks.update(t.id, { updatedAt: Date.now() - 30 * 3600 * 1000 });
  const backdated = tasks.get(t.id);
  backdated.updatedAt = Date.now() - 30 * 3600 * 1000;
  const i = tasks.items.findIndex((x) => x.id === t.id);
  tasks.items[i] = backdated;
  assert.match(tasks.meta(backdated), /已停 30 小时/);
});

test('a finished task is never flagged as stale', () => {
  const tasks = newTasks();
  tasks.staleHours = 1;
  const t = tasks.create({ title: 'done thing', accept: { cmd: 'echo ok' } });
  tasks.verify(t.id, { by: 'yy', ok: true, exitCode: 0 });
  const done = tasks.get(t.id);
  done.updatedAt = Date.now() - 48 * 3600 * 1000;
  assert.doesNotMatch(tasks.meta(done), /已停/);
});

test('a fresh task is not flagged', () => {
  const tasks = newTasks();
  tasks.staleHours = 24;
  const t = tasks.create({ title: 'new', waitingOn: 'ningyao' });
  assert.doesNotMatch(tasks.meta(tasks.get(t.id)), /已停/);
});

/* ── the wake resolves to the right conversation ──────
   A task thread and the operator thread must never resume the same session. */

import { SessionStore } from './sessions.mjs';

test('a task wake and an operator wake resolve to different sessions', () => {
  const { hub, delivered, messages } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  hub.sessions.set('yy', 'main', 'session-main');
  hub.sessions.set('yy', 'task:T1', 'session-task');

  // Operator thread: no taskId.
  const plain = messages.append({ room: 'team', from: 'human', text: '@yy hi', mentions: ['yy'] });
  hub.clearInFlight('yy', 'test');
  hub.wake(plain);
  const p1 = delivered.find((d) => d.id === 'yy').payload;
  assert.equal(p1.sessionScope, 'main');
  assert.equal(p1.sessionId, 'session-main');

  // Task thread.
  const inTask = messages.append({ room: 'team', from: 'human', text: '@yy task', mentions: ['yy'], taskId: 'T1' });
  hub.clearInFlight('yy', 'test');
  delivered.length = 0;
  hub.wake(inTask);
  const p2 = delivered.find((d) => d.id === 'yy').payload;
  assert.equal(p2.sessionScope, 'task:T1');
  assert.equal(p2.sessionId, 'session-task');
  assert.notEqual(p1.sessionId, p2.sessionId);
});

test('a scope with no session asks for a fresh conversation', () => {
  const { hub, delivered, messages } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  const m = messages.append({ room: 'team', from: 'human', text: '@yy new task', mentions: ['yy'], taskId: 'T9' });
  hub.clearInFlight('yy', 'test');
  hub.wake(m);
  const payload = delivered.find((d) => d.id === 'yy').payload;
  assert.equal(payload.sessionId, null, 'null tells the connector to start one');
});

test('a reply stores its session against the scope it answered', () => {
  const { hub, messages, tasks } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  const task = tasks.create({ title: 'T4' });
  const ask = messages.append({ room: 'team', from: 'human', text: '@ningyao go', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ok', sessionId: 'session-task-reply' });
  assert.equal(hub.sessions.get('ningyao', 'task:' + task.id), 'session-task-reply');
  assert.equal(hub.sessions.get('ningyao', 'main'), null, 'a task reply must not touch main');
});

test('an operator reply updates main, not a task', () => {
  const { hub, messages } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  const ask = messages.append({ room: 'team', from: 'human', text: '@ningyao hello', mentions: ['ningyao'] });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'hi', sessionId: 'session-main-reply' });
  assert.equal(hub.sessions.get('ningyao', 'main'), 'session-main-reply');
});

/* ── the reply says which thread it belongs to ────────
   Deriving the scope from msgId looked equivalent and was not: when the
   lookup missed, the task's session id landed in 'main' and the task thread
   then resumed the operator's conversation. */

test('an explicit sessionScope wins over the source message', () => {
  const { hub, messages, tasks } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  const task = tasks.create({ title: 'T4' });
  const ask = messages.append({ room: 'team', from: 'human', text: '@ningyao go', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ok', sessionId: 'session-task', sessionScope: 'task:' + task.id });
  assert.equal(hub.sessions.get('ningyao', 'task:' + task.id), 'session-task');
  assert.equal(hub.sessions.get('ningyao', 'main'), null, 'main must not be touched');
});

test('a reply whose msgId does not resolve stores nothing', () => {
  const { hub } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  hub.reply({ agentId: 'ningyao', msgId: 99999, text: 'stray', sessionId: 'session-stray' });
  assert.equal(hub.sessions.get('ningyao', 'main'), null, 'a guess is worse than no record');
  assert.equal(hub.sessions.get('ningyao', 'task:99999'), null);
});

test('a task wake never resolves to the operator session', () => {
  const { hub, messages } = makeHub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sess-'));
  hub.sessions = new SessionStore({ dataDir: dir });
  hub.sessions.set('yy', 'main', 'session-main');
  const m = messages.append({ room: 'team', from: 'human', text: '@yy do it', mentions: ['yy'], taskId: 'T1' });
  assert.equal(hub.sessionForScope({ id: 'yy' }, 'task:T1'), null, 'must start a new conversation, not resume main');
});
