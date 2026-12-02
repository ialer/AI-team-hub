/**
 * Tasks hold the state a conversation cannot.
 *
 * Measured on the T4 access request: asked 11-28, key sent 11-29, chased 12-02,
 * key sent again. Nothing recorded that the request was waiting on an account,
 * so every agent re-derived the state from chat and got a different answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { TaskStore } from './tasks.mjs';
import { Hub, normalizeArtifacts } from './hub.mjs';

/** Minimal in-memory stand-in for JsonStore. */
function memStore() {
  const data = {};
  return {
    all: () => ({ ...data }),
    get: (k, d) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : d),
    set: (k, v) => { data[k] = v; return v; },
    delete: (k) => { delete data[k]; },
  };
}

const newTasks = () => new TaskStore(memStore());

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

test('a task without a wait is open, not awaiting', () => {
  const tasks = newTasks();
  assert.equal(tasks.create({ title: 'x' }).status, 'open');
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
  assert.equal(tasks.get(t.id).status, 'open');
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

test('setting a wait flips the task to awaiting; clearing it does not mark done', () => {
  const tasks = newTasks();
  const t = tasks.create({ title: 'T4' });
  assert.equal(tasks.update(t.id, { waitingOn: 'ningyao', waitingBy: 'yy' }).status, 'awaiting');
  const cleared = tasks.update(t.id, { waitingOn: null });
  assert.equal(cleared.status, 'open', 'a cleared wait is not completion');
  assert.equal(tasks.update(t.id, { status: 'done' }).status, 'done');
});

test('list filters by status and owner', () => {
  const tasks = newTasks();
  const a = tasks.create({ title: 'a', owner: 'ningyao' });
  tasks.create({ title: 'b', owner: 'ningxi' });
  tasks.update(a.id, { status: 'done' });
  assert.equal(tasks.list({ status: 'done' }).length, 1);
  assert.equal(tasks.list({ owner: 'ningxi' }).length, 1);
  assert.equal(tasks.list().length, 2);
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
  // The operator relays the request to ningyao inside the task; ningyao answers
  // there without mentioning yy. yy must still hear it.
  const ask = messages.append({ room: 'team', from: 'human', text: '宁瑶 给 yy 开 T4 权限', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ssh yy@1.2.3.4 -p 22', artifacts: [{ name: 't4 连接信息', kind: 'note' }] });
  assert.deepEqual(delivered.map((d) => d.id), ['yy']);
  const payload = delivered[0].payload;
  assert.equal(payload.waitingSettled.by, 'ningyao');
  assert.equal(payload.waitingSettled.waitingFor, 'SSH');
  assert.equal(payload.taskId, task.id);
});

test('a reply that already reached the waiter does not wake it twice', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  // yy asked directly, so replyTo alone already delivers this turn.
  const ask = messages.append({ room: 'team', from: 'yy', text: '请给 SSH', mentions: ['ningyao'], taskId: task.id });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ssh ...' });
  assert.equal(delivered.filter((d) => d.id === 'yy').length, 1, 'one message, one turn');
  // The wait is still settled — it is the delivery that must not repeat.
  assert.equal(tasks.get(task.id).waitingOn, null);
});

test('a reply outside the task does not settle the wait', () => {
  const { hub, delivered, messages, tasks } = makeHub();
  const task = tasks.create({ title: 'T4', waitingOn: 'ningyao', waitingBy: 'yy' });
  const ask = messages.append({ room: 'team', from: 'yy', text: 'hi', mentions: ['ningyao'] });
  hub.reply({ agentId: 'ningyao', msgId: ask.id, text: 'ok' });
  // replyTo still wakes yy — that is the reply path working, not the task path.
  // What must not happen is the task being recorded as settled.
  assert.equal(tasks.get(task.id).waitingOn, 'ningyao');
  assert.equal(delivered[0].payload.waitingSettled, undefined);
});

/* ── artifacts ── */

test('artifacts keep a name, a kind and a locator', () => {
  const out = normalizeArtifacts([
    { name: 'yy_t4_ed25519.pub', kind: 'key', uri: 'viking://resources/inbox/k.md' },
    { uri: 'https://example.com/x' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].kind, 'key');
  assert.equal(out[1].name, 'https://example.com/x', 'a bare uri still gets a label');
});

test('an unknown artifact kind falls back to file', () => {
  assert.equal(normalizeArtifacts([{ name: 'x', kind: 'nonsense' }])[0].kind, 'file');
});

test('artifacts are capped and junk is dropped', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ name: 'f' + i }));
  assert.equal(normalizeArtifacts(many).length, 10);
  assert.deepEqual(normalizeArtifacts([null, 'x', {}, { name: '' }]), []);
});
