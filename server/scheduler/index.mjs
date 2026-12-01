/**
 * Scheduler — cron-style timed tasks for ATH.
 *
 * Five fields, whitespace separated: minute hour day-of-month month day-of-week.
 * `*`, lists (`1,15`), ranges (`9-17`) and steps (`/5`) are supported; names are not.
 *
 * Deliberately dependency-free: the hub ships with zero runtime dependencies, and
 * a scheduler only needs to answer "does this minute match?" once a minute.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Does one cron field match a value? */
function fieldMatches(field, value, min, max) {
  for (const part of String(field).split(',')) {
    const [range, step] = part.split('/');
    const stride = step ? Number(step) : 1;
    if (!stride || stride < 1) continue;
    let lo;
    let hi;
    if (range === '*') { lo = min; hi = max; }
    else if (range.includes('-')) {
      const [a, b] = range.split('-');
      lo = Number(a); hi = Number(b);
    } else {
      lo = hi = Number(range);
    }
    if (lo >= min && hi <= max && value >= lo && value <= hi && (value - lo) % stride === 0) return true;
  }
  return false;
}

/** Does a cron expression match a given moment? */
export function cronMatches(expr, date = new Date()) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) return false;
  return fieldMatches(f[0], date.getMinutes(), 0, 59)
    && fieldMatches(f[1], date.getHours(), 0, 23)
    && fieldMatches(f[2], date.getDate(), 1, 31)
    && fieldMatches(f[3], date.getMonth() + 1, 1, 12)
    && fieldMatches(f[4], date.getDay(), 0, 6);
}

export class Scheduler {
  /**
   * @param {{hub: object, surfaces?: object|null, log?: object}} deps
   * @param {string} dataDir
   */
  constructor({ hub, surfaces = null, log = console } = {}, dataDir) {
    this.hub = hub;
    this.surfaces = surfaces;
    this.log = log;
    this.dataDir = dataDir;
    this.rules = this.loadRules();
    this.timer = null;
    this.lastTick = ''; // minute key, so a rule fires at most once per minute
    // Rules currently mid-flight. A 90-second webhook must not start a second
    // copy of itself when the next minute ticks.
    this.running = new Set();
  }

  loadRules() {
    const file = path.join(this.dataDir, 'scheduler.json');
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(parsed)) {
        this.log.line?.('scheduler: scheduler.json is not an array, ignoring it');
        return [];
      }
      return parsed;
    } catch (e) {
      // Silence here means an operator edits the file, nothing happens, and
      // there is nothing in the log to explain why.
      this.log.line?.(`scheduler: cannot read scheduler.json (${e.message}), starting with no rules`);
      return [];
    }
  }

  saveRules() {
    const file = path.join(this.dataDir, 'scheduler.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(this.rules, null, 2), 'utf8');
  }

  start() {
    // Check often enough that a rule never waits a whole extra minute.
    this.timer = setInterval(() => this.tick(), 15_000);
    this.timer.unref?.();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(now = new Date()) {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (minuteKey === this.lastTick) return; // still the same minute
    this.lastTick = minuteKey;

    for (const rule of this.rules) {
      if (rule.enabled === false) continue;
      let due = false;
      try {
        due = cronMatches(rule.cron, now);
      } catch (e) {
        this.log.line?.(`scheduler: rule ${rule.id} has a bad cron: ${e.message}`);
        continue;
      }
      if (!due) continue;

      if (this.running.has(rule.id)) {
        this.log.line?.(`scheduler: rule ${rule.id} still running, skipping this minute`);
        continue;
      }

      // A rule that throws must not take the hub down with it: the rejection is
      // handled here, and the flight marker is released either way.
      this.running.add(rule.id);
      this.trigger(rule)
        .catch((e) => this.log.line?.(`scheduler: rule ${rule.id} failed: ${e.message}`))
        .finally(() => this.running.delete(rule.id));
    }
  }

  async trigger(rule) {
    this.log.line?.(`scheduler: triggering ${rule.id}`);
    const cb = rule.callback || { type: 'message' };

    if (cb.type === 'message' || !cb.type) {
      await this.hub.say({
        room: rule.room || 'team',
        from: 'scheduler',
        text: rule.message || '',
      });
      return;
    }

    if (cb.type === 'surface') {
      // The workbench is the durable home for a scheduled artefact: a message
      // scrolls away, the shelf keeps it.
      if (!this.surfaces) throw new Error('scheduler: surfaces not wired');
      const author = { id: 'scheduler', name: '调度器' };
      const target = cb.target === 'tasks' ? 'tasks' : 'docs';

      if (target === 'docs') {
        const item = await this.surfaces.write('docs', {
          id: cb.id || rule.id,
          content: cb.content || '',
          overwrite: cb.overwrite !== false,
          author,
        });
        this.log.line?.(`scheduler: surface docs ${item.id} ← ${rule.id}`);
        return;
      }

      const item = await this.surfaces.write('tasks', {
        upsert: {
          id: cb.id || rule.id,
          title: cb.title || rule.id,
          status: cb.status || 'todo',
        },
        author,
      });
      this.log.line?.(`scheduler: surface tasks ${rule.id}`);
      void item;
      return;
    }

    if (cb.type === 'webhook') {
      try {
        const res = await fetch(cb.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cb.body || { id: rule.id, at: Date.now() }),
          signal: AbortSignal.timeout(cb.timeoutMs || 10_000),
        });
        this.log.line?.(`scheduler: webhook ${rule.id} → ${res.status}`);
      } catch (e) {
        this.log.line?.(`scheduler: webhook ${rule.id} failed: ${e.message}`);
      }
      return;
    }

    if (cb.type === 'chain') {
      const next = this.rules.find((r) => r.id === cb.nextRuleId);
      if (!next) {
        this.log.line?.(`scheduler: chain ${rule.id} → missing rule ${cb.nextRuleId}`);
        return;
      }
      await this.trigger(next);
    }
  }

  addRule(rule) {
    if (!rule.id || !rule.cron) throw new Error('rule needs id and cron');
    this.rules = this.rules.filter((r) => r.id !== rule.id);
    this.rules.push(rule);
    this.saveRules();
    return rule;
  }

  removeRule(id) {
    this.rules = this.rules.filter((r) => r.id !== id);
    this.saveRules();
  }

  setEnabled(id, enabled) {
    const rule = this.rules.find((r) => r.id === id);
    if (!rule) return null;
    rule.enabled = enabled !== false;
    this.saveRules();
    return rule;
  }

  enableRule(id) { return this.setEnabled(id, true); }
  disableRule(id) { return this.setEnabled(id, false); }
}
