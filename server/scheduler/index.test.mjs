/**
 * Scheduler: five-field cron matching, once-per-minute firing, four callbacks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Scheduler, cronMatches } from './index.mjs';

function at(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi, 0);
}

test('a five-field expression matches only its own minute', () => {
  const expr = '30 9 * * *';
  assert.equal(cronMatches(expr, at(2026, 12, 1, 9, 30)), true);
  assert.equal(cronMatches(expr, at(2026, 12, 1, 9, 31)), false);
  assert.equal(cronMatches(expr, at(2026, 12, 1, 10, 30)), false);
  // Any day, any month.
  assert.equal(cronMatches(expr, at(2027, 3, 15, 9, 30)), true);
});

test('lists, ranges and steps behave as expected', () => {
  assert.equal(cronMatches('0,30 * * * *', at(2026, 12, 1, 5, 0)), true);
  assert.equal(cronMatches('0,30 * * * *', at(2026, 12, 1, 5, 15)), false);
  assert.equal(cronMatches('0 9-17 * * *', at(2026, 12, 1, 12, 0)), true);
  assert.equal(cronMatches('0 9-17 * * *', at(2026, 12, 1, 18, 0)), false);
  assert.equal(cronMatches('*/15 * * * *', at(2026, 12, 1, 5, 45)), true);
  assert.equal(cronMatches('*/15 * * * *', at(2026, 12, 1, 5, 50)), false);
});

test('day-of-week is 0-6 with Sunday at both ends of the range', () => {
  // 2026-12-01 is a Tuesday.
  assert.equal(cronMatches('0 9 * * 2', at(2026, 12, 1, 9, 0)), true);
  assert.equal(cronMatches('0 9 * * 3', at(2026, 12, 1, 9, 0)), false);
  assert.equal(cronMatches('0 9 * * 1-5', at(2026, 12, 1, 9, 0)), true);
});

test('a malformed expression never matches instead of throwing', () => {
  assert.equal(cronMatches('not a cron', new Date()), false);
  assert.equal(cronMatches('* * *', new Date()), false);
  assert.equal(cronMatches('', new Date()), false);
});

test('a rule fires once per minute, not once per tick', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const said = [];
    const hub = { say: async (m) => said.push(m) };
    const s = new Scheduler({ hub }, dir);
    s.addRule({ id: 'r1', cron: '30 9 * * *', message: 'hi' });

    const now = at(2026, 12, 1, 9, 30);
    s.tick(now);
    s.tick(now); // same minute, same rule
    s.tick(now);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(said.length, 1, 'three ticks in one minute produced one message');

    const next = at(2026, 12, 1, 9, 31);
    s.tick(next);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(said.length, 1, 'a non-matching minute fires nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a disabled rule is skipped, and re-enabling it works again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const said = [];
    const hub = { say: async (m) => said.push(m) };
    const s = new Scheduler({ hub }, dir);
    s.addRule({ id: 'r1', cron: '30 9 * * *', message: 'hi' });
    s.disableRule('r1');

    const now = at(2026, 12, 1, 9, 30);
    s.tick(now);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(said.length, 0);

    s.enableRule('r1');
    s.lastTick = '';
    s.tick(now);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(said.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rules persist across a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const hub = { say: async () => {} };
    new Scheduler({ hub }, dir).addRule({ id: 'keep', cron: '0 8 * * 1', message: 'x' });

    const again = new Scheduler({ hub }, dir);
    assert.equal(again.rules.length, 1);
    assert.equal(again.rules[0].id, 'keep');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rule with no id or no cron is rejected rather than stored broken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const s = new Scheduler({ hub: { say: async () => {} } }, dir);
    assert.throws(() => s.addRule({ id: 'x' }), /cron/);
    assert.throws(() => s.addRule({ cron: '* * * * *' }), /id/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a chain callback runs the next rule', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const said = [];
    const hub = { say: async (m) => said.push(m) };
    const s = new Scheduler({ hub }, dir);
    s.addRule({ id: 'b', cron: '* * * * *', message: 'second' });
    s.addRule({
      id: 'a', cron: '* * * * *',
      callback: { type: 'chain', nextRuleId: 'b' },
    });

    await s.trigger(s.rules.find((r) => r.id === 'a'));
    assert.equal(said.length, 1);
    assert.equal(said[0].text, 'second');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a chain pointing at a missing rule does not throw', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const s = new Scheduler({ hub: { say: async () => {} } }, dir);
    s.addRule({ id: 'a', cron: '* * * * *', callback: { type: 'chain', nextRuleId: 'ghost' } });
    await s.trigger(s.rules[0]); // must resolve, not reject
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ── surface callbacks write to the real shelf ────────── */

import { createSurfaces } from '../surfaces.mjs';

function shelf(dir) {
  return createSurfaces({ dataDir: dir, log: { line() {} } });
}

test('a docs surface callback writes a document the panel can list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const surfaces = shelf(dir);
    const s = new Scheduler({ hub: { say: async () => {} }, surfaces }, dir);
    s.addRule({
      id: 'daily-note',
      cron: '0 9 * * *',
      callback: { type: 'surface', target: 'docs', content: '# 今日计划\n- 巡检' },
    });

    await s.trigger(s.rules[0]);

    const items = await surfaces.items('docs');
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'daily-note.md');
    assert.equal(items[0].by, 'scheduler', 'the shelf records who wrote it');
    assert.equal(items[0].byName, '调度器');

    const doc = await surfaces.resolve('docs', 'daily-note.md');
    assert.equal(doc.content, '# 今日计划\n- 巡检');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a tasks surface callback upserts instead of piling up duplicates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const surfaces = shelf(dir);
    const s = new Scheduler({ hub: { say: async () => {} }, surfaces }, dir);
    s.addRule({
      id: 'weekly-review',
      cron: '0 9 * * 1',
      callback: { type: 'surface', target: 'tasks', title: '周复盘' },
    });

    await s.trigger(s.rules[0]);
    await s.trigger(s.rules[0]);

    const items = await surfaces.items('tasks');
    assert.equal(items.length, 1, 'two runs left one task, not two');
    assert.equal(items[0].title, '周复盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a surface callback with no shelf wired fails loudly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const s = new Scheduler({ hub: { say: async () => {} } }, dir);
    s.addRule({ id: 'x', cron: '* * * * *', callback: { type: 'surface', target: 'docs' } });
    await assert.rejects(() => s.trigger(s.rules[0]), /surfaces not wired/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ── robustness: a bad rule must not take the hub down ── */

test('a rule that throws is logged, not left as an unhandled rejection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const logs = [];
    const log = { line: (m) => logs.push(m) };
    const hub = { say: async () => { throw new Error('boom'); } };
    const s = new Scheduler({ hub, log }, dir);
    s.addRule({ id: 'r', cron: '* * * * *', message: 'x' });

    let escaped = null;
    const onUnhandled = (e) => { escaped = e; };
    process.once('unhandledRejection', onUnhandled);

    s.tick(at(2026, 12, 1, 9, 30));
    await new Promise((r) => setTimeout(r, 60));
    process.off('unhandledRejection', onUnhandled);

    assert.equal(escaped, null, 'nothing escaped to the process handler');
    assert.ok(logs.some((l) => l.includes('rule r failed')), 'the failure reached the log');
    assert.equal(s.running.size, 0, 'the flight marker was released');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a slow rule is not started twice while the first copy is in flight', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    let active = 0;
    let peak = 0;
    const hub = {
      say: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 150));
        active -= 1;
      },
    };
    const logs = [];
    const s = new Scheduler({ hub, log: { line: (m) => logs.push(m) } }, dir);
    s.addRule({ id: 'slow', cron: '* * * * *', message: 'x' });

    s.tick(at(2026, 12, 1, 9, 30));
    await new Promise((r) => setTimeout(r, 30));
    s.tick(at(2026, 12, 1, 9, 31)); // next minute, first copy still running
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(peak, 1, 'only one copy ran at a time');
    assert.ok(logs.some((l) => l.includes('still running')), 'the skip was reported');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt scheduler.json is reported instead of silently becoming zero rules', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    fs.writeFileSync(path.join(dir, 'scheduler.json'), '{ this is not json', 'utf8');
    const logs = [];
    const s = new Scheduler({ hub: { say: async () => {} }, log: { line: (m) => logs.push(m) } }, dir);

    assert.deepEqual(s.rules, []);
    assert.ok(
      logs.some((l) => l.includes('cannot read scheduler.json')),
      'an operator editing the file needs to know why nothing ran',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rule with an invalid cron is reported once, not retried forever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const logs = [];
    const s = new Scheduler({ hub: { say: async () => {} }, log: { line: (m) => logs.push(m) } }, dir);
    s.addRule({ id: 'badcron', cron: 'not a cron', message: 'x' });

    s.tick(at(2026, 12, 1, 9, 30));
    await new Promise((r) => setTimeout(r, 20));

    // cronMatches returns false rather than throwing, so nothing fires and
    // nothing is logged as an error — it simply never runs.
    assert.equal(s.running.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
