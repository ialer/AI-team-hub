/**
 * Discussion gates — the stop conditions of a discussion, as data.
 *
 * Each gate is one object with:
 *   id      stable name
 *   when    'pre-turn'  checked before asking for the next contribution
 *           'post-turn' checked after a contribution is recorded
 *           'final'     checked when the loop runs out of turns
 *   status  the discussion status to finish with
 *   check   (record, state) => { reason } | null
 *
 * Order matters only within the same `when`: the first gate that fires wins.
 * Adding a stop condition means adding one entry here, not editing the loop.
 */
import { similarity } from './similarity.mjs';

export const GATES = [
  {
    id: 'timeout',
    when: 'pre-turn',
    status: 'timeout',
    check(record, state) {
      if (Date.now() > state.deadline) return { reason: 'discussion timeout' };
      return null;
    },
  },
  {
    id: 'budget',
    when: 'pre-turn',
    status: 'budget',
    check(record) {
      if (record.tokens >= record.policy.maxTokens) return { reason: 'token budget exhausted' };
      return null;
    },
  },
  {
    id: 'keyword',
    when: 'post-turn',
    status: 'keyword',
    check(record, state) {
      // Only this round's text: a keyword said three turns ago is not a reason
      // to stop now.
      const texts = state.roundTexts || [];
      const hit = (record.policy.stopOn || []).find((k) => k && texts.some((t) => t.includes(k)));
      if (hit) return { reason: `stop keyword "${hit}"` };
      return null;
    },
  },
  {
    id: 'convergence',
    when: 'post-turn',
    status: 'converged',
    check(record, state) {
      // Serial: compare the last N contributions, one against the next.
      // Parallel: compare this round's independent answers against each other.
      const texts = state.recentTexts || [];
      const need = state.parallel ? 2 : record.policy.convergenceRounds;
      if (texts.length < need) return null;
      const sims = [];
      for (let i = 1; i < texts.length; i++) sims.push(similarity(texts[i - 1], texts[i]));
      if (sims.length && sims.every((s) => s > 0.9)) {
        return { reason: 'contributions stopped changing' };
      }
      return null;
    },
  },
  {
    id: 'max-turns',
    when: 'final',
    // _finish maps this to 'done'; the literal is kept so stopReason stays
    // distinguishable from a convergence finish.
    status: 'max-turns',
    check(record, state) {
      if (state.acceptedTurns >= record.policy.maxTurns) {
        return { reason: `reached ${record.policy.maxTurns} turns` };
      }
      return null;
    },
  },
];

/**
 * Run every gate registered for a moment.
 * @returns {{id: string, status: string, reason: string}|null}
 */
export function runGates(when, record, state) {
  for (const gate of GATES) {
    if (gate.when !== when) continue;
    const hit = gate.check(record, state);
    if (hit) return { id: gate.id, status: gate.status, reason: hit.reason };
  }
  return null;
}
