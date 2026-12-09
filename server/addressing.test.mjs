/**
 * Message addressing: who gets which slice of a multi-mention message.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSegments, isMultiAddress, addressingHint } from './addressing.mjs';

test('a single mention keeps the whole text (backwards compatible)', () => {
  const segs = parseSegments('@ningxi disk check', ['ningxi']);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].agentId, 'ningxi');
  assert.equal(segs[0].text, '@ningxi disk check');
});

test('no mentions produce no segments', () => {
  assert.deepEqual(parseSegments('chatter', []), []);
  assert.deepEqual(parseSegments('', null), []);
});

test('two mentions each get only their own slice', () => {
  const text = '@ningxi task A: disk' + String.fromCharCode(10) + '@ningyao task B: memory';
  const segs = parseSegments(text, ['ningxi', 'ningyao']);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].agentId, 'ningxi');
  assert.equal(segs[0].text, 'task A: disk');
  assert.equal(segs[1].agentId, 'ningyao');
  assert.equal(segs[1].text, 'task B: memory');
});

test('a trailing block with no mention stays with the addressed agent', () => {
  const text = '@ningxi task A' + String.fromCharCode(10) + 'shared background note';
  const segs = parseSegments(text, ['ningxi', 'ningyao']);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].agentId, 'ningxi');
  assert.match(segs[0].text, /shared background note/);
});

test('an agent mentioned twice gets one merged slice', () => {
  const text = '@ningxi first' + String.fromCharCode(10) + '@ningyao other' + String.fromCharCode(10) + '@ningxi more';
  const segs = parseSegments(text, ['ningxi', 'ningyao']);
  assert.equal(segs.length, 2);
  const nx = segs.find((s) => s.agentId === 'ningxi');
  assert.match(nx.text, /first/);
  assert.match(nx.text, /more/);
});

test('unknown @tokens are ignored rather than creating empty segments', () => {
  const text = '@nobody hi' + String.fromCharCode(10) + '@ningxi task A';
  const segs = parseSegments(text, ['ningxi']);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].agentId, 'ningxi');
});

const ROSTER = [
  { id: 'ningxi', name: '宁汐' },
  { id: 'ningyao', name: '宁瑶' },
];

test('mention display names resolve the same as ids', () => {
  const text = '@宁汐 disk' + String.fromCharCode(10) + '@宁瑶 memory';
  const segs = parseSegments(text, ['ningxi', 'ningyao'], ROSTER);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].agentId, 'ningxi');
  assert.equal(segs[0].text, 'disk');
  assert.equal(segs[1].agentId, 'ningyao');
});

test('without a roster only literal ids are split', () => {
  const text = '@宁汐 disk' + String.fromCharCode(10) + '@宁瑶 memory';
  const segs = parseSegments(text, ['ningxi', 'ningyao']);
  assert.equal(segs.length, 1, 'display-name tokens are unknown, so nothing splits');
  assert.equal(segs[0].agentId, 'ningxi');
});

test('isMultiAddress only fires for two or more', () => {
  assert.equal(isMultiAddress([]), false);
  assert.equal(isMultiAddress(['a']), false);
  assert.equal(isMultiAddress(['a', 'b']), true);
});

/* ── only a line-leading mention opens a section ──
   Measured 2026-12-08 on hub message #929: the splitter cut at every @token in
   the body, so an agent whose receipt quoted someone's name received the
   fragment between two references — one character, "后", out of a 704-character
   message. Both ends reported "stored text is complete, delivered text is not",
   and it took a cross-node comparison to see that the cut was our own. */

const NINGYAO = { id: 'ningyao', name: '宁瑶' };
const NINGWEI = { id: 'ningwei', name: '宁薇' };
const HUMAN = { id: 'human', name: '操作者' };
const ADDRESSEES = [NINGYAO, NINGWEI, HUMAN];
const NL = String.fromCharCode(10);

const segmentFor = (text, mentions, id) =>
  parseSegments(text, mentions, ADDRESSEES).find((s) => s.agentId === id);

test('an in-line mention is content, not a boundary (hub #929 shape)', () => {
  const text = '@ningyao @操作者' + NL + NL
    + '**先更正我自己**：上一条推断错了。' + NL
    + '1. 头部完整。' + NL
    + '2. 唯一一条先 @ningyao 后 @ningwei 的，缺的正好是 @ningwei 及其之前的内容。' + NL
    + '3. 你这条是 @操作者 @ningwei 在前，头部完整。';
  const mine = segmentFor(text, ['ningyao', 'ningwei', 'human'], 'ningyao');
  assert.ok(mine, 'the addressee must get a segment');
  assert.ok(mine.text.length > 50, 'expected the body, got ' + mine.text.length + ' chars');
  assert.match(mine.text, /先更正我自己/);
  assert.match(mine.text, /头部完整/);
});

test('a newline starts a line; the mention right after it still splits', () => {
  const text = '@ningyao' + NL + '你负责 A。' + NL + '@ningwei' + NL + '你负责 B。';
  const segs = parseSegments(text, ['ningyao', 'ningwei'], ADDRESSEES);
  assert.equal(segs.find((s) => s.agentId === 'ningyao').text, '你负责 A。');
  assert.equal(segs.find((s) => s.agentId === 'ningwei').text, '你负责 B。');
});

test('a CRLF line ending counts as a line start, leading space does not', () => {
  const crlf = '@ningyao\r\n你负责 A。\r\n@ningwei\r\n你负责 B。';
  const segs = parseSegments(crlf, ['ningyao', 'ningwei'], ADDRESSEES);
  assert.equal(segs.find((s) => s.agentId === 'ningyao').text, '你负责 A。');
  assert.equal(segs.find((s) => s.agentId === 'ningwei').text, '你负责 B。');

  // Indentation in front of the token is still "the start of the line".
  const indented = '@ningyao' + NL + '  @ningwei 你负责 B。';
  const two = parseSegments(indented, ['ningyao', 'ningwei'], ADDRESSEES);
  assert.equal(two.find((s) => s.agentId === 'ningyao'), undefined,
    'an empty slice is skipped, so the caller falls back to the full text');
  assert.equal(two.find((s) => s.agentId === 'ningwei').text, '你负责 B。');
});

test('a quoted line does not split: its prefix is not whitespace', () => {
  const text = '@ningyao 看这条' + NL
    + '> @ningwei 这是引用里的话' + NL
    + '> 引用结束';
  const mine = segmentFor(text, ['ningyao', 'ningwei'], 'ningyao');
  assert.match(mine.text, /这是引用里的话/, 'the quote stays inside the slice it appears in');
  assert.equal(segmentFor(text, ['ningyao', 'ningwei'], 'ningwei'), undefined,
    'a mention inside a quote does not create a second section');
});

test('an addressee mentioned only in-line falls back to the whole text, not an empty string', () => {
  // The splitter cannot invent a slice for someone with no line-leading token;
  // buildWakePayload answers `mine ? mine.text : message.text`, so the caller
  // gets the full text. This pins the splitter half of that contract.
  const text = '@ningwei 你负责 A。' + NL + '另外提醒 @ningyao 看下 B 的结论。';
  const segs = parseSegments(text, ['ningwei', 'ningyao'], ADDRESSEES);
  assert.equal(segmentFor(text, ['ningwei', 'ningyao'], 'ningyao'), undefined,
    'no invented segment for a purely in-line mention');
  const wei = segs.find((s) => s.agentId === 'ningwei');
  assert.match(wei.text, /另外提醒 @ningyao 看下 B 的结论/, 'the in-line mention stays readable in the body');
});

/* Known gap, recorded on purpose: a mention on its own line inside a fenced
   code block still opens a section, because a fence line starts with ``` and
   the line under it looks line-leading. That is the block/quote patch's job;
   docs/ADDRESSING.md names the owner so both patches do not assume the other
   handled it. */

test('KNOWN GAP: a mention inside a fence still splits (owned by the block patch)', () => {
  const fence = '```';
  const text = '@ningyao @操作者' + NL + NL + fence + NL + '@ningwei' + NL + fence + NL + '请核对。';
  const wei = segmentFor(text, ['ningyao', 'ningwei'], 'ningwei');
  assert.ok(wei, 'documenting current behaviour: the fence does not protect it');
});

/* ── telling the sender when nobody was woken ──
   Measured 2026-12-09: "现在几点" went out with no @ and the sender waited a
   minute for an answer that could never come. The response said nothing. */

test('a message with no address at all warns about the names it mentions', () => {
  const hints = addressingHint('现在几点了，宁瑶那边还在忙吗', [], ADDRESSEES);
  const yao = hints.find((h) => h.agentId === 'ningyao');
  assert.ok(yao, 'the plain name is worth a warning');
  assert.equal(yao.reason, 'no-at');
});

test('an @ that sits inside a fence warns as quoted, not as a mention', () => {
  const fence = '```';
  const text = '回执：' + NL + fence + NL + '@ningwei 请确认' + NL + fence + NL + '以上。';
  const hints = addressingHint(text, [], ADDRESSEES);
  const hit = hints.find((h) => h.agentId === 'ningwei');
  assert.ok(hit);
  assert.equal(hit.reason, 'quoted');
  assert.match(hit.message, /代码块或引用行/);
});

test('an agent that was actually addressed gets no warning', () => {
  const hints = addressingHint('@ningwei 你看下', ['ningwei'], ADDRESSEES);
  assert.deepEqual(hints, []);
});

test('text that names nobody produces no warnings', () => {
  assert.deepEqual(addressingHint('今天的进度还行', [], ADDRESSEES), []);
});

test('a name inside a longer word is not a mention of that agent', () => {
  // "ningweix" must not be read as ningwei + x.
  assert.deepEqual(addressingHint('ningweix 是别的东西', [], ADDRESSEES), []);
});