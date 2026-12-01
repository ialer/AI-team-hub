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
    const s = new Scheduler(hub, dir);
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
    const s = new Scheduler(hub, dir);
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
    new Scheduler(hub, dir).addRule({ id: 'keep', cron: '0 8 * * 1', message: 'x' });

    const again = new Scheduler(hub, dir);
    assert.equal(again.rules.length, 1);
    assert.equal(again.rules[0].id, 'keep');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rule with no id or no cron is rejected rather than stored broken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-sched-'));
  try {
    const s = new Scheduler({ say: async () => {} }, dir);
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
    const s = new Scheduler(hub, dir);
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
    const s = new Scheduler({ say: async () => {} }, dir);
    s.addRule({ id: 'a', cron: '* * * * *', callback: { type: 'chain', nextRuleId: 'ghost' } });
    await s.trigger(s.rules[0]); // must resolve, not reject
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
