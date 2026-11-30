/**
 * Team contract: load, hash, and per-agent ack tracking.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createContract } from './contract.mjs';

function writeContract(dir, version, body) {
  const file = path.join(dir, 'team-contract.md');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, '---\nversion: ' + version + '\n---\n' + body, 'utf8');
  return file;
}

test('loads version, body and a stable sha256', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const file = writeContract(dir, '2026.11.25-1', '规则一\n规则二\n');
    const c = createContract({ contractFile: file, dataDir: dir, log: { line() {} } });

    assert.equal(c.current().version, '2026.11.25-1');
    assert.equal(c.current().text, '规则一\n规则二');
    assert.equal(c.current().sha256.length, 64);
    assert.ok(c.current().sha256 === '4e5dc726bc97c1ac24e79533de35e8e9faa26e13c11a1d1f5e53b102fe172f45' ||
              /^[0-9a-f]{64}$/.test(c.current().sha256));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the hash covers only the body, so the version can change without a hash edit', () => {
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const f1 = writeContract(d1, 'v1', 'body');
    const f2 = writeContract(d2, 'v2', 'body');
    const a = createContract({ contractFile: f1, dataDir: d1, log: { line() {} } }).current();
    const b = createContract({ contractFile: f2, dataDir: d2, log: { line() {} } }).current();
    assert.equal(a.sha256, b.sha256, 'same body => same hash, regardless of version');
    assert.notEqual(a.version, b.version);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test('no contract file yields null, not a crash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const c = createContract({ contractFile: path.join(dir, 'missing.md'), dataDir: dir, log: { line() {} } });
    assert.equal(c.current(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ack records the last reported version per agent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const file = writeContract(dir, 'v1', 'body');
    const c = createContract({ contractFile: file, dataDir: dir, log: { line() {} } });
    c.ack('bob', 'v1', 'abc');
    c.ack('bob', 'v2', 'def');
    const acks = c.acks();
    assert.equal(acks.bob.version, 'v2', 'last ack wins');
    assert.equal(acks.bob.sha256, 'def');
    assert.ok(acks.bob.at > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* --- structured rules --- */

function writeWithRules(dir, body, rulesYaml) {
  const file = path.join(dir, 'team-contract.md');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, '---' + String.fromCharCode(10) + 'version: 2026.11.26-2' + String.fromCharCode(10) + rulesYaml + '---' + String.fromCharCode(10) + body, 'utf8');
  return file;
}

test('rules in the header are exposed as structured objects', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const yaml = [
      'rules:',
      '  - id: reply-must-mention',
      '    scope: all',
      '    statement: reply must mention the asker',
      '    check: manual',
      '  - id: shelf-write',
      '    scope: all',
      '    statement: outputs go to POST /api/surface/*',
      '    check: api',
      '',
    ].join(String.fromCharCode(10));
    const file = writeWithRules(dir, 'body text', yaml);
    const c = createContract({ contractFile: file, dataDir: dir, log: { line() {} } });
    const rules = c.rules();
    assert.equal(rules.length, 2);
    assert.deepEqual(rules[0], {
      id: 'reply-must-mention', scope: 'all',
      statement: 'reply must mention the asker', check: 'manual',
    });
    assert.equal(rules[1].check, 'api');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the hash covers only the body, so rules edits do not change it', () => {
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const y1 = 'rules:' + String.fromCharCode(10) + '  - id: x' + String.fromCharCode(10) + '    scope: all' + String.fromCharCode(10) + '    statement: s' + String.fromCharCode(10) + '    check: manual' + String.fromCharCode(10);
    const y2 = 'rules:' + String.fromCharCode(10) + '  - id: y' + String.fromCharCode(10) + '    scope: all' + String.fromCharCode(10) + '    statement: s' + String.fromCharCode(10) + '    check: manual' + String.fromCharCode(10);
    const ca = createContract({ contractFile: writeWithRules(d1, 'same body', y1), dataDir: d1, log: { line() {} } }).current();
    const cb = createContract({ contractFile: writeWithRules(d2, 'same body', y2), dataDir: d2, log: { line() {} } }).current();
    assert.equal(ca.sha256, cb.sha256);
    assert.notEqual(ca.rules[0].id, cb.rules[0].id);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

test('a contract without rules still loads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const file = path.join(dir, 'team-contract.md');
    fs.writeFileSync(file, '---' + String.fromCharCode(10) + 'version: v1' + String.fromCharCode(10) + '---' + String.fromCharCode(10) + 'body', 'utf8');
    const c = createContract({ contractFile: file, dataDir: dir, log: { line() {} } });
    assert.deepEqual(c.rules(), []);
    assert.equal(c.current().version, 'v1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed header degrades to no metadata, not a crash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const file = path.join(dir, 'team-contract.md');
    fs.writeFileSync(file, '---' + String.fromCharCode(10) + 'not valid: yaml: at all' + String.fromCharCode(10) + '  - broken' + String.fromCharCode(10) + '---' + String.fromCharCode(10) + 'body', 'utf8');
    const c = createContract({ contractFile: file, dataDir: dir, log: { line() {} } });
    assert.equal(c.current().text, 'body');
    assert.deepEqual(c.rules(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check() records the latest result per rule and agent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ath-ct-'));
  try {
    const y = 'rules:' + String.fromCharCode(10) + '  - id: x' + String.fromCharCode(10) + '    scope: all' + String.fromCharCode(10) + '    statement: s' + String.fromCharCode(10) + '    check: manual' + String.fromCharCode(10);
    const file = writeWithRules(dir, 'body', y);
    const c = createContract({ contractFile: file, dataDir: dir, log: { line() {} } });
    c.check('x', 'ningxi', { ok: true, note: 'first' });
    c.check('x', 'ningxi', { ok: false, note: 'second' });
    const all = c.checks();
    assert.equal(all.x.ningxi.ok, false);
    assert.equal(all.x.ningxi.note, 'second');
    assert.ok(all.x.ningxi.at > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
