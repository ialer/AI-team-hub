/**
 * Rules that can be checked, checked.
 *
 * Measured 2026-12-09: the contract had carried seven rules for two weeks with
 * `check: manual` on every one of them — a sentence the model is asked to
 * honour, and the only feedback for breaking it was another sentence. These
 * tests pin the two that a machine can actually decide.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { checkReply, DEFAULT_DEPTH_LIMIT, DEFAULT_MAX_CHARS } from './reply-check.mjs';
import { createMentionResolver } from './mentions.mjs';

const AGENTS = [
  { id: 'ningyao', name: '宁瑶', enabled: true },
  { id: 'ningwei', name: '宁薇', enabled: true },
  { id: 'human', name: '操作者', enabled: true },
];

const reply = (over) => checkReply({
  text: '结论：通了。',
  source: { id: 100, from: 'ningyao', text: '问一下' },
  depth: 1,
  agents: AGENTS,
  ...over,
});

/* ── deep replies: the agent is told, not rewritten ── */

test('a deep reply with no mention is warned, and its text is left alone', () => {
  const r = reply({ depth: DEFAULT_DEPTH_LIMIT });
  assert.equal(r.text, '结论：通了。', 'the rule must not decide who gets woken');
  assert.equal(r.fixed, null);
  const w = r.warnings.find((x) => x.rule === 'reply-depth-needs-mention');
  assert.ok(w, 'the agent still needs to know delivery will not happen on its own');
  assert.equal(w.recipient, 'ningyao');
  assert.match(w.why, /自己.*@/);
});

test('a deep reply that already names the recipient is not warned', () => {
  const r = reply({ text: '@ningyao 结论：通了。', depth: 11 });
  assert.equal(r.text, '@ningyao 结论：通了。');
  assert.deepEqual(r.warnings.filter((w) => w.rule === 'reply-depth-needs-mention'), []);
});

test('a display name counts as addressing the recipient', () => {
  const r = reply({ text: '@宁瑶 结论：通了。', depth: 11 });
  assert.deepEqual(r.warnings.filter((w) => w.rule === 'reply-depth-needs-mention'), []);
});

test('a shallow reply says nothing: the reply button still wakes the author', () => {
  const r = reply({ depth: DEFAULT_DEPTH_LIMIT - 1 });
  assert.equal(r.fixed, null);
  assert.deepEqual(r.warnings.filter((w) => w.rule === 'reply-depth-needs-mention'), []);
});

test('answering the operator never warns about addressing them', () => {
  const r = reply({ depth: 9, source: { id: 100, from: 'human', text: '问一下' } });
  assert.deepEqual(r.warnings.filter((w) => w.rule === 'reply-depth-needs-mention'), []);
});

test('a reply with no resolvable source is not touched', () => {
  const r = reply({ source: null, depth: 9 });
  assert.equal(r.fixed, null);
  assert.equal(r.text, '结论：通了。');
});

/* ── length is a warning, never a cut ── */

test('an over-long reply is warned about, not shortened', () => {
  const long = '字'.repeat(DEFAULT_MAX_CHARS + 1);
  const r = reply({ text: long });
  assert.equal(r.text.length, DEFAULT_MAX_CHARS + 1, 'content is never lost to a length rule');
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].rule, 'reply-length');
  assert.equal(r.warnings[0].limit, DEFAULT_MAX_CHARS);
});

test('a reply at the limit is fine', () => {
  assert.deepEqual(reply({ text: '字'.repeat(DEFAULT_MAX_CHARS) }).warnings, []);
});

test('the limit can be raised by config', () => {
  const r = reply({ text: '字'.repeat(50), maxChars: 20 });
  assert.equal(r.warnings[0].limit, 20);
});

/* ── a failure notice is not a turn ── */

test('noWake skips both the mention fix and the length warning', () => {
  const r = reply({ text: '⚠️ 处理失败：'.repeat(400), depth: 11, noWake: true });
  assert.equal(r.fixed, null, 'must not prepend @ — that re-woke the author 45 times');
  assert.deepEqual(r.warnings, [], 'a notice is not graded as a chat reply');
  assert.ok(r.text.startsWith('⚠️ 处理失败'), 'text passes through untouched');
});

/* ── the stored text is exactly what the agent wrote ── */

test('the check never rewrites the message; addressing stays the agent decision', () => {
  // The old rule prepended @recipient here. Two separate incidents proved that
  // deciding who gets woken is not the rule's call: a failure notice re-woke
  // its author 45 times (2026-12-09), and three agents exchanged 78 "@someone 。"
  // messages (2026-12-11) each auto-addressed by this line.
  const r = reply({ text: '本线程结束，不再回执。', depth: 33 });
  assert.equal(r.text, '本线程结束，不再回执。');
  assert.deepEqual(createMentionResolver(AGENTS)(r.text), [], 'nothing is addressed');
});
