/**
 * Message addressing: who gets which slice of a multi-mention message.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSegments, isMultiAddress } from './addressing.mjs';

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