/**
 * Discussion gates: each stop condition is one entry in a table, and the loop
 * only asks "did anything fire at this moment?".
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { GATES, runGates } from './gates.mjs';
import { similarity } from './similarity.mjs';

function record(over = {}) {
  return {
    tokens: 0,
    policy: {
      maxTokens: 200_000,
      maxTurns: 12,
      stopOn: [],
      convergenceRounds: 3,
      ...over.policy,
    },
    ...over,
  };
}

function state(over = {}) {
  return {
    deadline: Date.now() + 60_000,
    acceptedTurns: 0,
    roundTexts: [],
    recentTexts: [],
    ...over,
  };
}

test('the table holds the five documented gates', () => {
  assert.deepEqual(GATES.map((g) => g.id), ['timeout', 'budget', 'keyword', 'convergence', 'max-turns']);
  for (const g of GATES) {
    assert.ok(['pre-turn', 'post-turn', 'final'].includes(g.when), `${g.id} has a known moment`);
    assert.equal(typeof g.check, 'function');
  }
});

test('a gate only runs at its own moment', () => {
  const r = record({ tokens: 999_999 });
  const s = state();
  assert.equal(runGates('post-turn', r, s), null, 'budget is not a post-turn concern');
  const hit = runGates('pre-turn', r, s);
  assert.equal(hit.id, 'budget');
  assert.equal(hit.status, 'budget');
});

test('wall clock fires only after the deadline', () => {
  const r = record();
  assert.equal(runGates('pre-turn', r, state({ deadline: Date.now() + 60_000 })), null);
  const hit = runGates('pre-turn', r, state({ deadline: Date.now() - 1 }));
  assert.equal(hit.id, 'timeout');
  assert.equal(hit.status, 'timeout');
});

test('token budget fires at the limit, not one token below it', () => {
  const r = record({ policy: { maxTokens: 100 } });
  assert.equal(runGates('pre-turn', { ...r, tokens: 99 }, state()), null);
  assert.equal(runGates('pre-turn', { ...r, tokens: 100 }, state()).id, 'budget');
});

test('a keyword said three turns ago does not stop the discussion now', () => {
  const r = record({ policy: { stopOn: ['结论：'] } });
  const s = state({ roundTexts: ['我补充一点'], recentTexts: ['结论：就这样', '我补充一点'] });
  assert.equal(runGates('post-turn', r, s), null);
});

test('a keyword in this round does stop it', () => {
  const r = record({ policy: { stopOn: ['结论：'] } });
  const hit = runGates('post-turn', r, state({ roundTexts: ['结论：不做了'] }));
  assert.equal(hit.id, 'keyword');
  assert.match(hit.reason, /结论：/);
});

test('serial convergence needs a full window of near-identical contributions', () => {
  const r = record({ policy: { convergenceRounds: 3 } });
  const same = '完全相同的一句话';
  assert.equal(runGates('post-turn', r, state({ recentTexts: [same, same] })), null, 'window not full yet');
  const hit = runGates('post-turn', r, state({ recentTexts: [same, same, same] }));
  assert.equal(hit.id, 'convergence');
  assert.equal(hit.status, 'converged');
});

test('serial convergence ignores a window that still changes', () => {
  const r = record({ policy: { convergenceRounds: 3 } });
  const s = state({ recentTexts: ['第一个观点', '完全不同的第二个观点', '第三个角度又不一样'] });
  assert.equal(runGates('post-turn', r, s), null);
});

test('parallel convergence compares this round only, and needs just two', () => {
  const r = record({ policy: { convergenceRounds: 3 } });
  const same = '独立作答但内容一致';
  const hit = runGates('post-turn', r, state({ parallel: true, recentTexts: [same, same] }));
  assert.equal(hit.id, 'convergence');
});

test('the turn cap is a final-moment gate', () => {
  const r = record({ policy: { maxTurns: 4 } });
  assert.equal(runGates('pre-turn', r, state({ acceptedTurns: 4 })), null);
  const hit = runGates('final', r, state({ acceptedTurns: 4 }));
  assert.equal(hit.id, 'max-turns');
  // _finish maps this literal to 'done'; the literal must survive so the
  // stopReason stays readable.
  assert.equal(hit.status, 'max-turns');
  assert.match(hit.reason, /reached 4 turns/);
});

test('similarity is 1 for identical text and 0 for unrelated text', () => {
  assert.equal(similarity('一模一样', '一模一样'), 1);
  assert.equal(similarity('完全不同', '毫无关系'), 0);
  // Re-wrapping the same words must not read as a new contribution.
  assert.equal(similarity('先做A 再做B', '先做A\n再做B'), 1);
});
