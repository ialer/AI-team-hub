/**
 * Adapter helpers.
 *
 * The session flag split is the one that bit in production: it looked like a
 * CLI usage error, not like a quoting bug, and only appeared on the *second*
 * message to an agent (the first has no session to resume).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { sessionArgs } from './adapters/builtin.mjs';

test('a flag with a placeholder becomes two argv tokens', () => {
  // The bug: pushing "--resume local-abc" as ONE argument makes argparse read a
  // single unknown flag and print usage instead of resuming.
  assert.deepEqual(
    sessionArgs('--resume {sessionId}', 'local-abc'),
    ['--resume', 'local-abc'],
  );
  assert.deepEqual(
    sessionArgs('--session-id {sessionId}', 'session-1'),
    ['--session-id', 'session-1'],
  );
});

test('a bare placeholder stays one token (positional session argument)', () => {
  // The dsh wrapper script takes the session id as a positional argument.
  assert.deepEqual(sessionArgs('{sessionId}', 'session-1'), ['session-1']);
});

test('an array template is passed through unchanged', () => {
  assert.deepEqual(
    sessionArgs(['--session-id', '{sessionId}'], 's9'),
    ['--session-id', 's9'],
  );
});

test('no session means no extra arguments', () => {
  assert.deepEqual(sessionArgs('--resume {sessionId}', ''), []);
  assert.deepEqual(sessionArgs('--resume {sessionId}', null), []);
  assert.deepEqual(sessionArgs('', 'sid'), []);
  assert.deepEqual(sessionArgs(undefined, 'sid'), []);
});

test('extra internal whitespace does not produce empty tokens', () => {
  assert.deepEqual(
    sessionArgs('  --resume   {sessionId}  ', 'sid'),
    ['--resume', 'sid'],
  );
});

/* ── reasoning must never be mistaken for the answer ──
   Measured 2026-12-09: six messages went out carrying the model's own
   thinking ("Let me carefully parse this...") because the parser accepted a
   text field from any row. */

import { parseNdjson } from './adapters/builtin.mjs';

const ndjson = (rows) => rows.map((r) => JSON.stringify(r)).join('\n');

test('reasoning rows do not supply the answer', () => {
  const raw = ndjson([
    { type: 'session', sessionId: 's1' },
    { type: 'reasoning', text: 'Let me carefully parse this. The message is...' },
    { type: 'final', text: '可用' },
  ]);
  assert.equal(parseNdjson(raw).text, '可用');
});

test('a reasoning row after an empty final row does not win', () => {
  // This is the exact shape that leaked: the final row carried an empty
  // string, so the old "!text" fallback was still true when reasoning arrived.
  const raw = ndjson([
    { type: 'final', text: '' },
    { type: 'reasoning', text: 'Let me think about what the user wants...' },
  ]);
  assert.equal(parseNdjson(raw).text, '');
});

test('only reasoning, no final: the answer stays empty rather than leaking', () => {
  const raw = ndjson([
    { type: 'reasoning', text: 'I should answer in Chinese.' },
    { type: 'reasoning_delta', text: ' But first...' },
  ]);
  assert.equal(parseNdjson(raw).text, '');
});

test('thinking and thought rows are treated the same as reasoning', () => {
  for (const type of ['thinking', 'thought', 'thinking_delta']) {
    const raw = ndjson([{ type, text: 'internal monologue' }, { type: 'final', text: 'ok' }]);
    assert.equal(parseNdjson(raw).text, 'ok', type + ' leaked');
  }
});

test('a reasoning flag on the row is enough to skip it', () => {
  const raw = ndjson([
    { type: 'chunk', reasoning: true, text: 'hmm' },
    { type: 'final', text: 'answer' },
  ]);
  assert.equal(parseNdjson(raw).text, 'answer');
});

test('hermes result rows still supply the answer', () => {
  const raw = ndjson([{ type: 'result', text: 'done' }]);
  assert.equal(parseNdjson(raw).text, 'done');
});
