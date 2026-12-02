/**
 * Tasks: one array in data/tasks.json.
 *
 * A task is one thing seen from two sides. The panel lists it and the operator
 * edits it; the hub reads it to know who is blocked on whom. Those were built
 * as two stores — an array the panel rewrote per request and a keyed file the
 * hub wrote — which meant two shapes of the same word and a file each would
 * misread as empty. One file, one writer: this.
 *
 * Status is a superset of the panel's original vocabulary (todo / doing / done)
 * so existing tasks keep their meaning; `awaiting` and `blocked` are what a
 * conversation cannot express on its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STATUSES = ['todo', 'doing', 'awaiting', 'blocked', 'done', 'cancelled'];

/** Statuses a wait can move a task into or out of on its own. */
const ACTIVE = new Set(['todo', 'doing', 'awaiting']);

const MAX_TASKS = 500;

const str = (v, n) => (v == null ? undefined : String(v).trim().slice(0, n) || undefined);

function newId() {
  return 'tsk_' + crypto.randomBytes(6).toString('hex');
}

export class TaskStore {
  constructor({ dataDir, log = null }) {
    this.file = path.join(dataDir, 'tasks.json');
    this.log = log;
    this.read();
  }

  read() {
    let mtime = 0;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.items = Array.isArray(raw) ? raw.filter((t) => t && t.id) : [];
    } catch {
      this.items = [];
    }
    this.mtime = mtime;
    return this.items;
  }

  /** Reload when someone else (the panel, an editor) touched the file. */
  refresh() {
    try {
      if (fs.statSync(this.file).mtimeMs !== this.mtime) this.read();
    } catch { /* file gone; keep what we have */ }
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
    try { this.mtime = fs.statSync(this.file).mtimeMs; } catch { /* next read resets it */ }
    this.log?.line(`tasks: saved ${this.items.length}`);
  }

  all() {
    this.refresh();
    return this.items.slice();
  }

  list({ status, room, owner, limit = 200 } = {}) {
    this.refresh();
    return this.items
      .filter((t) => (!status || t.status === status))
      .filter((t) => (!room || t.room === room))
      .filter((t) => (!owner || t.owner === owner || t.requester === owner))
      .slice(-limit)
      .reverse();
  }

  get(id) {
    if (!id) return null;
    this.refresh();
    return this.items.find((t) => t.id === id) || null;
  }

  /**
   * Add a task. A wait makes it `awaiting` without being asked: the state
   * follows the fact, so a caller cannot record a wait and leave the task
   * looking idle.
   */
  create({ id, title, owner, requester, room, status, waitingOn, waitingBy, waitingFor, notes } = {}) {
    // Read first: an edit made outside the hub must survive this write.
    this.refresh();
    const text = str(title, 200);
    if (!text) throw new Error('task needs a title');
    const now = Date.now();
    const task = {
      id: str(id, 64) || newId(),
      title: text,
      status: STATUSES.includes(status) ? status : (waitingOn ? 'awaiting' : 'todo'),
      createdAt: now,
      updatedAt: now,
    };
    this.assign(task, { owner, requester, room, waitingOn, waitingBy, waitingFor, notes });
    const i = this.items.findIndex((t) => t.id === task.id);
    if (i >= 0) this.items[i] = { ...this.items[i], ...task, createdAt: this.items[i].createdAt || now };
    else this.items.push(task);
    this.trim();
    this.save();
    return this.get(task.id);
  }

  update(id, patch = {}) {
    const cur = this.get(id);
    if (!cur) return null;
    const next = { ...cur };
    if (patch.title != null) {
      const t = str(patch.title, 200);
      if (!t) throw new Error('task needs a title');
      next.title = t;
    }
    if (patch.status != null) {
      if (!STATUSES.includes(patch.status)) throw new Error('bad status: ' + patch.status);
      next.status = patch.status;
    }
    this.assign(next, patch);
    // A wait that was just set implies the task is waiting; clearing it puts
    // the task back to doing rather than claiming it is finished.
    if (patch.waitingOn && !patch.status) next.status = 'awaiting';
    if (patch.waitingOn === null && !patch.status && next.status === 'awaiting') next.status = 'doing';
    next.updatedAt = Date.now();
    const i = this.items.findIndex((t) => t.id === id);
    this.items[i] = next;
    this.save();
    return next;
  }

  /** Copy the coordination fields when the patch carries them. */
  assign(target, patch) {
    for (const [key, max] of [
      ['owner', 64], ['requester', 64], ['room', 64],
      ['waitingOn', 64], ['waitingBy', 64], ['waitingFor', 300], ['notes', 2000],
    ]) {
      if (patch[key] !== undefined) target[key] = str(patch[key], max) ?? null;
    }
  }

  remove(id) {
    this.refresh();
    const before = this.items.length;
    this.items = this.items.filter((t) => t.id !== id);
    if (this.items.length === before) return false;
    this.save();
    return true;
  }

  /**
   * The wait a reply satisfies, if any.
   *
   * Called after an agent speaks: when the speaker is exactly who the task was
   * waiting on, the wait is over and the blocked party should hear about it
   * without anyone typing an @.
   */
  settleWait(taskId, speaker) {
    const task = this.get(taskId);
    if (!task || !task.waitingOn || task.waitingOn !== speaker) return null;
    const waiter = task.waitingBy;
    if (!waiter || waiter === speaker) return null;
    const waitingFor = task.waitingFor || '';
    const task2 = this.update(task.id, {
      waitingOn: null,
      waitingBy: null,
      waitingFor: null,
      status: ACTIVE.has(task.status) ? 'doing' : task.status,
    });
    return { task: task2, waiter, waitingFor };
  }

  /** Keep the newest N; finished tasks are the first to go. */
  trim() {
    if (this.items.length <= MAX_TASKS) return;
    const excess = this.items.length - MAX_TASKS;
    const finished = this.items
      .filter((t) => t.status === 'done' || t.status === 'cancelled')
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    const drop = new Set(finished.slice(0, excess).map((t) => t.id));
    if (drop.size) this.items = this.items.filter((t) => !drop.has(t.id));
  }

  /** One line for the panel list: status, owner, and who it is blocked on. */
  meta(task) {
    return [
      task.status || 'todo',
      task.owner ? '@' + task.owner : null,
      task.waitingOn ? '等 @' + task.waitingOn : null,
    ].filter(Boolean).join(' · ');
  }
}
