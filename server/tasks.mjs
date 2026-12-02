/**
 * Tasks: the thing a conversation is about.
 *
 * ATH stored messages and nothing else, so a request lived entirely in prose.
 * Measured on the T4 access request: asked 11-28, key sent 11-29, chased 12-02,
 * key sent again — because no record said "waiting for the account to exist".
 * Every agent re-derived the state from chat history and got a different answer.
 *
 * A task is deliberately small: who asked, who owns it, what it is waiting for.
 * Messages carry `taskId`; the task carries the state those messages cannot.
 */
import crypto from 'node:crypto';

export const STATUSES = ['open', 'awaiting', 'blocked', 'done', 'cancelled'];

const MAX_TASKS = 500;

function newId() {
  return 'tsk_' + crypto.randomBytes(6).toString('hex');
}

export class TaskStore {
  constructor(store) {
    this.store = store;
  }

  /** All tasks, newest first. */
  list({ status, room, owner, limit = 100 } = {}) {
    const all = Object.values(this.store.all());
    return all
      .filter((t) => (!status || t.status === status))
      .filter((t) => (!room || t.room === room))
      .filter((t) => (!owner || t.owner === owner || t.requester === owner))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  get(id) {
    return id ? this.store.get(id, null) : null;
  }

  /**
   * Create a task.
   *
   * `waitingOn`/`waitingBy` are what make a handoff visible: the pair is who
   * the task is blocked on and who is blocked. Setting them turns a sentence
   * ("I am waiting for your SSH details") into something the hub can act on.
   */
  create({ title, owner, requester, room, waitingOn, waitingBy, waitingFor, status, notes } = {}) {
    const text = String(title || '').trim();
    if (!text) throw new Error('task needs a title');
    const now = Date.now();
    const task = {
      id: newId(),
      title: text.slice(0, 200),
      room: room || 'team',
      owner: owner || null,
      requester: requester || null,
      status: STATUSES.includes(status) ? status : (waitingOn ? 'awaiting' : 'open'),
      waitingOn: waitingOn || null,
      waitingBy: waitingBy || null,
      waitingFor: waitingFor ? String(waitingFor).slice(0, 300) : null,
      notes: notes ? String(notes).slice(0, 2000) : null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.set(task.id, task);
    this.trim();
    return task;
  }

  /** Merge a patch. Unknown keys are ignored so a client cannot invent fields. */
  update(id, patch = {}) {
    const cur = this.get(id);
    if (!cur) return null;
    const next = { ...cur };
    if (patch.title != null) next.title = String(patch.title).slice(0, 200);
    if (patch.status != null) {
      if (!STATUSES.includes(patch.status)) throw new Error('bad status: ' + patch.status);
      next.status = patch.status;
    }
    if (patch.owner !== undefined) next.owner = patch.owner || null;
    if (patch.requester !== undefined) next.requester = patch.requester || null;
    if (patch.waitingOn !== undefined) next.waitingOn = patch.waitingOn || null;
    if (patch.waitingBy !== undefined) next.waitingBy = patch.waitingBy || null;
    if (patch.waitingFor !== undefined) {
      next.waitingFor = patch.waitingFor ? String(patch.waitingFor).slice(0, 300) : null;
    }
    if (patch.notes !== undefined) {
      next.notes = patch.notes ? String(patch.notes).slice(0, 2000) : null;
    }
    // A wait that was just set implies the task is waiting; a cleared wait does
    // not imply it is done — the owner still has to say so.
    if (patch.waitingOn && !patch.status) next.status = 'awaiting';
    if (patch.waitingOn === null && next.status === 'awaiting' && !patch.status) next.status = 'open';
    next.updatedAt = Date.now();
    this.store.set(id, next);
    return next;
  }

  /**
   * The wait a message satisfies, if any.
   *
   * Called after an agent replies: if the speaker is exactly who the task was
   * waiting on, the wait is over and the blocked party should hear about it
   * without anyone typing an @.
   */
  settleWait(taskId, speaker) {
    const task = this.get(taskId);
    if (!task || !task.waitingOn) return null;
    if (task.waitingOn !== speaker) return null;
    const waiter = task.waitingBy;
    if (!waiter || waiter === speaker) return null;
    const settled = this.update(task.id, {
      waitingOn: null,
      waitingBy: null,
      waitingFor: null,
      status: 'open',
    });
    return { task: settled, waiter, waitingFor: task.waitingFor || '' };
  }

  /** Keep the newest N tasks; old finished ones are the first to go. */
  trim() {
    const all = Object.values(this.store.all());
    if (all.length <= MAX_TASKS) return;
    const done = all
      .filter((t) => t.status === 'done' || t.status === 'cancelled')
      .sort((a, b) => a.updatedAt - b.updatedAt);
    let excess = all.length - MAX_TASKS;
    for (const t of done) {
      if (excess <= 0) break;
      this.store.delete(t.id);
      excess--;
    }
  }
}
