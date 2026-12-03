/**
 * Tasks: one array in data/tasks.json.
 *
 * A task is one thing seen from two sides. The panel lists it and the operator
 * edits it; the hub reads it to know who is blocked on whom. One file, one
 * writer: this.
 *
 * Two rules this file exists to enforce, both learned from one incident
 * (T4 access, 2026-12-02): a reply is not a delivery, and an agent's opinion of
 * its own work is not evidence.
 *
 *   - The state vocabulary is A2A's (submitted / working / input-required /
 *     completed / failed / canceled / rejected). A client that speaks A2A should
 *     not have to learn a second set of names.
 *   - Only a passing `accept` command moves a task to completed. Speech moves
 *     it to input-required at most. Measured: ningyao said "connection info is
 *     ready", the wait cleared, and yy never got a working SSH.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STATUSES = [
  'submitted',
  'working',
  'input-required',
  'completed',
  'failed',
  'canceled',
  'rejected',
];

/** States a task can still move out of. */
export const ACTIVE = new Set(['submitted', 'working', 'input-required']);

/** What an older task record might say, mapped to the A2A vocabulary. */
const LEGACY_STATUS = {
  todo: 'submitted',
  doing: 'working',
  awaiting: 'input-required',
  blocked: 'input-required', // a blocked task is one waiting on someone
  done: 'completed',
  cancelled: 'canceled',
  open: 'working',
};

const MAX_TASKS = 500;
const MAX_ATTEMPTS = 3;

/**
 * Accept an old status name on the way in as well as on the way out.
 *
 * The panel's write API has taken `doing` since v0.4.1; a writer that has not
 * been updated should not start getting silently downgraded to `submitted`.
 */
function normalizeStatus(value) {
  const v = String(value || '');
  const mapped = LEGACY_STATUS[v] || v;
  return STATUSES.includes(mapped) ? mapped : null;
}

const str = (v, n) => (v == null ? undefined : String(v).trim().slice(0, n) || undefined);

function newId(prefix = 'tsk_') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

export class TaskStore {
  constructor({ dataDir, log = null, staleHours = 24 }) {
    this.file = path.join(dataDir, 'tasks.json');
    this.log = log;
    // An active task untouched for this long gets a note in the panel line.
    this.staleHours = Number(staleHours) || 0;
    this.read();
  }

  read() {
    let mtime = 0;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.items = (Array.isArray(raw) ? raw : []).filter((t) => t && t.id).map((t) => this.normalize(t));
    } catch {
      this.items = [];
    }
    this.mtime = mtime;
    return this.items;
  }

  /** Bring an older record onto the current vocabulary. Idempotent. */
  normalize(t) {
    if (LEGACY_STATUS[t.status]) t = { ...t, status: LEGACY_STATUS[t.status] };
    else if (!STATUSES.includes(t.status)) t = { ...t, status: 'submitted' };
    // Records written before the store owned timestamps have none. Say "unknown"
    // with 0 rather than inventing a date — a task that claims to be from 1970
    // is worse than one that admits it does not know.
    if (!Number.isFinite(t.createdAt)) t = { ...t, createdAt: 0 };
    if (!Number.isFinite(t.updatedAt)) t = { ...t, updatedAt: t.createdAt };
    if (Array.isArray(t.artifacts)) {
      t.artifacts = t.artifacts.map((a) => ({ ...a, id: a.id || newId('art_'), verified: !!a.verified }));
    }
    return t;
  }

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

  all() { this.refresh(); return this.items.slice(); }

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

  create({ id, title, owner, requester, room, status, waitingOn, waitingBy, waitingFor, accept, notes } = {}) {
    this.refresh();
    const text = str(title, 200);
    if (!text) throw new Error('task needs a title');
    const now = Date.now();
    const task = {
      id: str(id, 64) || newId(),
      title: text,
      status: normalizeStatus(status) || (waitingOn ? 'input-required' : 'submitted'),
      createdAt: now,
      updatedAt: now,
    };
    this.assign(task, { owner, requester, room, waitingOn, waitingBy, waitingFor, notes });
    if (accept) task.accept = this.cleanAccept(accept);
    const i = this.items.findIndex((t) => t.id === task.id);
    if (i >= 0) this.items[i] = { ...this.items[i], ...task, createdAt: this.items[i].createdAt || now };
    else this.items.push(task);
    this.trim();
    this.save();
    return this.get(task.id);
  }

  cleanAccept(accept) {
    if (!accept || typeof accept !== 'object') return undefined;
    const cmd = str(accept.cmd, 500);
    if (!cmd) return undefined;
    return { cmd, by: str(accept.by, 64) || null, timeoutSec: Number(accept.timeoutSec) || 60 };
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
      const s = normalizeStatus(patch.status);
      if (!s) throw new Error('bad status: ' + patch.status);
      next.status = s;
    }
    this.assign(next, patch);
    if (patch.accept !== undefined) next.accept = this.cleanAccept(patch.accept);
    if (patch.artifacts !== undefined) next.artifacts = patch.artifacts;
    if (patch.attempts !== undefined) next.attempts = patch.attempts;
    // Setting a wait means waiting; clearing it means the wait ended but the
    // work did not — only an accept can finish a task.
    if (patch.waitingOn && !patch.status) next.status = 'input-required';
    if (patch.waitingOn === null && !patch.status && next.status === 'input-required') next.status = 'working';
    next.updatedAt = Date.now();
    const i = this.items.findIndex((t) => t.id === id);
    this.items[i] = next;
    this.save();
    return next;
  }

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
   * The party the task was waiting on has spoken.
   *
   * This is a notification, not a settlement. The function reports who should
   * hear about it and leaves the state alone: speaking is not delivering.
   */
  progressFrom(taskId, speaker) {
    const task = this.get(taskId);
    if (!task || !task.waitingOn || task.waitingOn !== speaker) return null;
    const waiter = task.waitingBy;
    if (!waiter || waiter === speaker) return null;
    // A report can only ever un-block; it cannot complete.
    const next = this.update(task.id, { waitingOn: null, waitingBy: null, waitingFor: null, status: 'working' });
    return { task: next, waiter, waitingFor: task.waitingFor || '' };
  }

  /**
   * The accept command ran. This is the only path to 'completed'.
   *
   * Same idea as a pull request that needs its checks green: what an agent says
   * about its own work is not evidence, but an exit code is.
   */
  verify(taskId, { by, ok, exitCode, output } = {}) {
    const task = this.get(taskId);
    if (!task) return null;
    if (!task.accept) throw new Error('task has no accept command');
    const attempt = {
      at: Date.now(),
      by: str(by, 64) || null,
      ok: !!ok,
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      output: str(output, 1000) || '',
    };
    const attempts = [...(task.attempts || []), attempt].slice(-MAX_ATTEMPTS);
    const patch = {
      attempts,
      waitingOn: null,
      waitingBy: null,
      waitingFor: null,
      status: ok ? 'completed' : 'working',
    };
    if (ok) {
      // The accepted artifact, if the task carried one, is now verified.
      patch.artifacts = (task.artifacts || []).map((a) => ({ ...a, verified: true }));
    }
    const next = this.update(task.id, patch);
    return { task: next, attempt };
  }

  /**
   * Attach a deliverable to the task.
   *
   * A2A keeps artifacts as task outputs rather than as chat text, and that is
   * the point: an artifact can be replaced or verified without rewriting the
   * conversation, and "delivered" is a separate fact from "said".
   */
  addArtifact(taskId, { name, kind = 'file', uri, note, addedBy } = {}) {
    const task = this.get(taskId);
    if (!task) return null;
    const label = str(name, 120);
    const locator = str(uri, 500);
    if (!label && !locator) throw new Error('artifact needs a name or a uri');
    const artifact = {
      id: newId('art_'),
      name: label || locator,
      kind: str(kind, 32) || 'file',
      verified: false,
      addedBy: str(addedBy, 64) || null,
      at: Date.now(),
    };
    if (locator) artifact.uri = locator;
    if (note) artifact.note = str(note, 200);
    const artifacts = [...(task.artifacts || []), artifact].slice(-20);
    return this.update(taskId, { artifacts });
  }

  trim() {
    if (this.items.length <= MAX_TASKS) return;
    const excess = this.items.length - MAX_TASKS;
    const finished = this.items
      .filter((t) => !ACTIVE.has(t.status))
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    const drop = new Set(finished.slice(0, excess).map((t) => t.id));
    if (drop.size) this.items = this.items.filter((t) => !drop.has(t.id));
  }

  /** One line for the panel list. */
  meta(task) {
    const verified = (task.artifacts || []).filter((a) => a.verified).length;
    const total = (task.artifacts || []).length;
    return [
      task.status,
      task.owner ? '@' + task.owner : null,
      task.waitingOn ? '等 @' + task.waitingOn : null,
      total ? `产物 ${verified}/${total} 已验证` : null,
      this.staleNote(task),
    ].filter(Boolean).join(' · ');
  }

  /**
   * How long an unfinished task has sat still.
   *
   * Nothing else in the system notices this: a task waiting on someone who
   * stopped answering looks identical to one waiting on someone who is about
   * to. Measured 2026-12-03, a duplicate T4 task sat in input-required for
   * 22 hours and the only reason anyone saw it was that I went looking.
   */
  staleNote(task) {
    if (!ACTIVE.has(task.status)) return null;
    const limit = this.staleHours;
    if (!limit || !task.updatedAt) return null;
    const hours = (Date.now() - task.updatedAt) / 3600000;
    if (hours < limit) return null;
    return `已停 ${Math.floor(hours)} 小时`;
  }
}
