/**
 * What counts as a mention.
 *
 * Measured 2026-12-08: a receipt that pasted an earlier message woke the agent
 * named inside the paste (#831, #850). The paste was addressed to nobody in
 * particular and the quoted address inside it was read as a fresh one. Quoting
 * is how you show evidence, so the parser has to know the difference between
 * "I am addressing you" and "I am quoting what was said".
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createMentionResolver, maskQuotedRegions } from './mentions.mjs';

const agents = [
  { id: 'ningyao', name: '宁瑶', enabled: true },
  { id: 'ningwei', name: '宁薇', enabled: true },
];
const resolve = createMentionResolver(agents);

test('a mention inside a fenced code block does not wake anyone', () => {
  assert.deepEqual(resolve('回执：\n```\n@ningwei 上一条原文\n```\n'), []);
});

test('a mention on a ">" quote line does not wake anyone', () => {
  assert.deepEqual(resolve('你说过：\n> @ningwei 请确认\n'), []);
});

test('a mention inside inline code does not wake anyone', () => {
  assert.deepEqual(resolve('正则里的 `@ningwei` 只是示例'), []);
});

test('an email address is not a mention', () => {
  assert.deepEqual(resolve('写到 a@ningyao 这个地址'), []);
});

test('a real address still resolves, before and after quoted regions', () => {
  assert.deepEqual(
    resolve('@ningwei 看这段：\n> @ningyao 旧话\n```\n@ningyao\n```\n请确认。'),
    ['ningwei'],
  );
});

test('a Chinese sentence running into an address still resolves', () => {
  // The left boundary is ASCII-only because CJK has no word separator; making
  // it Unicode-aware would drop real addresses in Chinese prose.
  assert.deepEqual(resolve('请@ningwei，确认'), ['ningwei']);
});

test('an unterminated fence masks the rest', () => {
  assert.deepEqual(resolve('回执：\n```\n@ningwei'), []);
});

test('a --- separator does not mask a real address below it', () => {
  assert.deepEqual(resolve('回执\n---\n@ningwei 请确认'), ['ningwei']);
});

test('display names resolve the same way, quoted ones do not', () => {
  assert.deepEqual(resolve('@宁薇 请看\n> @宁瑶 旧话'), ['ningwei']);
});

test('maskQuotedRegions keeps ordinary prose intact', () => {
  const t = '@ningwei 你好\n\n正文没有引用。';
  assert.equal(maskQuotedRegions(t), t);
});

/* ── review notes from ningwei, 2026-12-09 ── */

test('a full-width ＠ is not a mention — quoting hygiene depends on it', () => {
  // Both nodes write "a＠b" when they want to show an address without waking
  // it. If the parser also accepted U+FF04 that trick would stop working.
  assert.deepEqual(resolve('回执里写的是 a＠ningyao，不是地址'), []);
});

test('KNOWN LIMIT: an unquoted paste is not protected', () => {
  // "Quote it with > or a fence" is the rule, and this pins the consequence:
  // a paste separated only by --- still counts, because --- marks a section.
  assert.deepEqual(resolve('回执\n---\n@ningwei 这是粘贴的原文'), ['ningwei']);
  // docs/MENTIONS.md names this; the contract asks for quoting as >.
});

test('two real addresses in one message both resolve', () => {
  // Regression guard for the loop: masking has to happen once, outside the
  // exec loop. Rebuilding the string on every iteration resets where the next
  // search starts and silently drops the second token.
  assert.deepEqual(resolve('@ningwei 先看\n@ningyao 再看'), ['ningwei', 'ningyao']);
});

test('the same address mentioned twice resolves once', () => {
  assert.deepEqual(resolve('@ningwei 一\n@ningwei 二'), ['ningwei']);
});

test('@all still expands to every enabled agent', () => {
  assert.deepEqual(resolve('@all 集合').sort(), ['ningwei', 'ningyao']);
  assert.deepEqual(resolve('> @all 引用里的集合'), [], 'quoted @all wakes nobody');
});
