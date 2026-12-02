/**
 * Tasks hold the state a conversation cannot.
 *
 * Measured on the T4 access request: asked 11-28, key sent 11-29, chased 12-02,
 * key sent again. Nothing recorded that the request was waiting on an account,
 * so every agent re-derived the state from chat and got a different answer.
 *
 * One store serves both the panel and the hub: the file is data/tasks.json and
 * its original vocabulary (todo / doing / done) still means what it did.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TaskStore } from './tasks.mjs';
import { Hub } from './hub.mjs';

function newTasks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  return new TaskStore({ dataDir: dir });
}

test('tasks live in the panel\'s file, in its original shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([
    { id: 't-001', title: 'existing', status: 'done', owner: 'ningwei' },
  ]));
  const tasks = new TaskStore({ dataDir: dir });
  assert.equal(tasks.get('t-001').status, 'done');
  const created = tasks.create({ title: 'new one' });
  assert.equal(created.status, 'todo');
  // The file stays an array the panel can read.
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  assert.ok(Array.isArray(onDisk));
  assert.equal(onDisk.length, 2);
});

test('a task records who asked, who owns it, and what it waits for', () => {
  const tasks = newTasks();
  const t = tasks.create({
    title: 'T4 云机授权',
    requester: 'yy',
    owner: 'ningyao',
    waitingOn: 'ningyao',
    waitingBy: 'yy',
    waitingFor: 'SSH 地址/端口/用户名',
  });
  assert.equal(t.status, 'awaiting');
  assert.equal(t.waitingOn, 'ningyao');
  assert.equal(t.waitingBy, 'yy');
  assert.equal(tasks.get(t.id).title, 'T4 云机授权');
});

test('a task needs a title', () => {
  const tasks = newTasks();
  assert.throws(() => tasks.create({ title: '   ' }), /title/);
});

test('an unknown status is rejected instead of stored', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'x' });
  assert.throws(() => tasks.update(t.id, { status: 'whatever' }), /bad status/);
});

test('the blocker speaking settles the wait and names the waiter', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', requester: 'yy', owner: 'ningyao', waitingOn: 'ningyao', waitingBy: 'yy', waitingFor: 'SSH' });
  const settled = tasks.settleWait(t.id, 'ningyao');
  assert.ok(settled);
  assert.equal(settled.waiter, 'yy');
  assert.equal(settled.waitingFor, 'SSH');
  assert.equal(tasks.get(t.id).waitingOn, null);
  // Settled means unblocked, not finished.
  assert.equal(tasks.get(t.id).status, 'doing');
});

test('someone else speaking does not settle the wait', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  assert.equal(tasks.settleWait(t.id, 'ningxi'), null);
  assert.equal(tasks.get(t.id).waitingOn, 'ningyao');
});

test('settling twice is a no-op, not a second wake', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  assert.ok(tasks.settleWait(t.id, 'ningyao'));
  assert.equal(tasks.settleWait(t.id, 'ningyao'), null);
});

test('setting a wait flips to awaiting; clearing it does not claim done', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4' });
  assert.equal(tasks.update(t.id, { waitingOn: 'ningyao', waitingBy: 'yy' }).status, 'awaiting');
  assert.equal(tasks.update(t.id, { waitingOn: null }).status, 'doing');
  assert.equal(tasks.update(t.id, { status: 'done' }).status, 'done');
});

test('list filters by status and by either party', () => {
  const tasks = newTasks();
  const a = tasks.create({ title: 'a', owner: 'ningyao' });
  tasks.create({ title: 'b', requester: 'ningxi' });
  tasks.update(a.id, { status: 'done' });
  assert.equal(tasks.list({ status: 'done' }).length, 1);
  assert.equal(tasks.list({ owner: 'ningxi' }).length, 1, 'the requester sees it too');
  assert.equal(tasks.list().length, 2);
});

test('an edit made outside the hub is picked up, not overwritten', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-tasks-'));
  const tasks = new TaskStore({ dataDir: dir });
  const t = tasks.create({ title: 'mine' });
  // Someone edits the file directly (the panel, an operator, a script).
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  onDisk[0].title = 'edited elsewhere';
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(onDisk));
  // A later write must not resurrect the old title.
  tasks.create({ title: 'second' });
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  assert.equal(after.find((x) => x.id === t.id).title, 'edited elsewhere');
});

/* ── hub integration: the waiter is woken without an @ ── */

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
    config: { defaultRoom: 'team', contextWindow: 10, wakeTimeout: 180, agents: [] },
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
    tasks,
  });
  hub.setWsSender((id, payload) => { delivered.push({ id, payload }); return true; });
  return { hub, delivered, messages, tasks };
}

test('the blocker replying wakes the waiter with no mention at all', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4', requester: 'yy', owner: 'ningyao', waitingOn: 'ningyao', waitingBy: 'yy', waitingFor: 'SSH' });
  const ask = messages.append({ room: 'team', from: 'human', text: '宁瑶 给 yy 开 T4 权限', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ssh yy@public-ip -p 22' });
  assert.deepEqual(delivered.map((d) => d.id), ['yy']);
  const payload = delivered[0].payload;
  assert.equal(payload.waitingSettled.by, 'ningyao');
  assert.equal(payload.waitingSettled.waitingFor, 'SSH');
  assert.equal(payload.taskId, task.id);
});

test('a reply that already reached the waiter does not wake it twice', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  const ask = messages.append({ room: 'team', from: 'yy', text: '请给 SSH', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ssh ...' });
  assert.equal(delivered.filter((d) => d.id === 'yy').length, 1, 'one message, one turn');
  assert.equal(tasks.get(task.id).waitingOn, null);
});

test('a reply outside the task does not settle the wait', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  const ask = messages.append({ room: 'team', from: 'yy', text: 'hi', mentions: ['ningyao'] });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ok' });
  assert.equal(tasks.get(task.id).waitingOn, 'ningyao');
  assert.equal(delivered[0].payload.waitingSettled, undefined);
});

test('the reply inherits the task it answers', () => {
  const { hub, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4' });
  const ask = messages.append({ room: 'team', from: 'human', text: 'go', mentions: ['ningyao'], taskId: task.id });
  const reply = hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ok' });
  assert.equal(reply.taskId, task.id);
});
