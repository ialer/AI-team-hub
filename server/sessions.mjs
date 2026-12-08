/**
 * Sessions: which conversation an agent is having, and about what.
 *
 * The bug this replaces: one `sessionId` per agent, kept in three places at
 * once (a mutable variable in the connector, registry presence, sessions.json)
 * and fought over by three writers — hello, the last wake result, and the
 * payload. Measured 2026-12-09: the operator talking to ningwei in the app and
 * ATH waking the same agent for a task tried to write the same dsh session, and
 * the loser failed with "already owned by an active write handle" or blocked
 * until the message expired.
 *
 * The model here is small and total:
 *
 *   key = (agentId, scope)
 *   scope = 'main'  — the operator's conversation with this agent
 *         = 'task:<taskId>' — one task's thread
 *
 * Different scopes resolve to different dsh sessions, so they can run at the
 * same time. Same scope is serialised by the connector's per-session lock,
 * which is what that lock was always for.
 *
 * The hub owns this file. A connector never remembers a session id between
 * wakes: it sends the one it was given and reports back whatever dsh returns.
 * One writer, one truth.
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_TASK_SESSIONS_PER_AGENT = 40;

/** A scope that names one task's thread. */
export const taskScope = (taskId) => (taskId ? `task:${taskId}` : 'main');

export class SessionStore {
  constructor({ dataDir, log = null }) {
    this.file = path.join(dataDir, 'sessions.json');
    this.log = log;
    this.read();
  }

  read() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {};
    } catch { raw = {}; }
    this.data = {};
    for (const [agentId, value] of Object.entries(raw)) {
      this.data[agentId] = this.normalizeAgent(value);
    }
    return this.data;
  }

  /**
   * Read an agent's record, upgrading the old flat shape.
   *
   * Before scopes existed the file was `{ "ningwei": "session-abc" }`. That
   * conversation is the operator's, so it becomes 'main' — anything else would
   * silently start a fresh thread and lose the history.
   */
  normalizeAgent(value) {
    if (typeof value === 'string') {
      return value ? { main: { sessionId: value, tokens: 0, updatedAt: Date.now() } , tasks: {} } : { tasks: {} };
    }
    if (!value || typeof value !== 'object') return { tasks: {} };
    const out = { tasks: {} };
    if (value.main && typeof value.main === 'object') out.main = { ...value.main };
    else if (typeof value.main === 'string') out.main = { sessionId: value.main, tokens: 0, updatedAt: Date.now() };
    const tasks = value.tasks && typeof value.tasks === 'object' ? value.tasks : {};
    for (const [scope, rec] of Object.entries(tasks)) {
      if (rec && typeof rec === 'object' && rec.sessionId) out.tasks[scope] = { ...rec };
    }
    return out;
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  agentRecord(agentId, create = false) {
    let rec = this.data[agentId];
    if (!rec && create) {
      rec = { tasks: {} };
      this.data[agentId] = rec;
    }
    return rec || null;
  }

  /** The session this agent is using for this scope, or null. */
  get(agentId, scope = 'main') {
    const rec = this.agentRecord(agentId);
    if (!rec) return null;
    const slot = scope === 'main' ? rec.main : rec.tasks[scope];
    return slot && slot.sessionId ? slot.sessionId : null;
  }

  /** Full record for one scope, for /api/agent/self and diagnostics. */
  describe(agentId, scope = 'main') {
    const rec = this.agentRecord(agentId);
    if (!rec) return null;
    const slot = scope === 'main' ? rec.main : rec.tasks[scope];
    return slot ? { scope, ...slot } : null;
  }

  /** Record the session id dsh reported for this scope. */
  set(agentId, scope, sessionId, { tokens = 0 } = {}) {
    if (!sessionId) return null;
    const rec = this.agentRecord(agentId, true);
    const now = Date.now();
    if (scope === 'main') {
      const prev = rec.main || {};
      rec.main = {
        ...prev,
        sessionId: String(sessionId),
        tokens: Number(tokens) || prev.tokens || 0,
        updatedAt: now,
      };
    } else {
      const prev = rec.tasks[scope] || {};
      rec.tasks[scope] = {
        ...prev,
        sessionId: String(sessionId),
        tokens: Number(tokens) || prev.tokens || 0,
        updatedAt: now,
      };
      this.trimTasks(rec);
    }
    this.save();
    return rec.main && scope === 'main' ? rec.main : rec.tasks[scope];
  }

  /** Keep only the most recently used task sessions. */
  trimTasks(rec) {
    const entries = Object.entries(rec.tasks);
    if (entries.length <= MAX_TASK_SESSIONS_PER_AGENT) return;
    entries
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(MAX_TASK_SESSIONS_PER_AGENT)
      .forEach(([scope]) => { delete rec.tasks[scope]; });
  }

  /**
   * Drop a binding so the next wake starts a fresh conversation.
   *
   * Returns the id that was dropped, or null if there was nothing to drop.
   * This does not touch dsh's own files — the caller (an agent, on its own
   * session) is the one who decides whether the old conversation is discarded.
   */
  reset(agentId, scope = 'main') {
    const rec = this.agentRecord(agentId);
    if (!rec) return null;
    let dropped = null;
    if (scope === 'main') {
      dropped = rec.main && rec.main.sessionId ? rec.main.sessionId : null;
      delete rec.main;
    } else {
      dropped = rec.tasks[scope] && rec.tasks[scope].sessionId ? rec.tasks[scope].sessionId : null;
      delete rec.tasks[scope];
    }
    if (dropped) {
      this.save();
      this.log?.line(`session reset ${agentId} [${scope}] was ${dropped}`);
    }
    return dropped;
  }

  /** Every scope this agent currently holds. */
  list(agentId) {
    const rec = this.agentRecord(agentId);
    if (!rec) return [];
    const out = [];
    if (rec.main && rec.main.sessionId) out.push({ scope: 'main', ...rec.main });
    for (const [scope, slot] of Object.entries(rec.tasks)) {
      if (slot && slot.sessionId) out.push({ scope, ...slot });
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /** Forget task sessions whose task is no longer active. */
  releaseFinished(isActiveTask) {
    let dropped = 0;
    for (const [, rec] of Object.entries(this.data)) {
      for (const scope of Object.keys(rec.tasks)) {
        const taskId = scope.startsWith('task:') ? scope.slice(5) : null;
        if (taskId && !isActiveTask(taskId)) {
          delete rec.tasks[scope];
          dropped++;
        }
      }
    }
    if (dropped) this.save();
    return dropped;
  }
}
