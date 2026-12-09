/**
 * Feedback that has to reach the agent that produced it.
 *
 * A rule check that returns `warnings` only to the HTTP caller is a rule check
 * nobody acting can see: the connector posts the reply, gets a 200 with a
 * warning, and throws the response away. Measured 2026-12-09 — an over-long
 * reply was warned at the API layer while the agent went on believing it had
 * done fine.
 *
 * The hub owns this queue, the same way it owns sessions and tasks. One warning
 * is delivered once, on the next wake; it is not replayed forever, and it does
 * not turn into a second reply to the message that triggered it.
 */
import { JsonStore } from './store.mjs';

const MAX_PENDING = 5;

export class FeedbackStore {
  constructor({ dataDir, log = null }) {
    this.store = new JsonStore(dataDir, 'feedback.json', {});
    this.log = log;
  }

  /** Queue the readable part of a rule warning for this agent. */
  put(agentId, warnings) {
    if (!agentId || !Array.isArray(warnings) || !warnings.length) return 0;
    const prev = this.store.get(agentId, []);
    const list = Array.isArray(prev) ? prev.slice() : [];
    for (const w of warnings) {
      if (!w) continue;
      list.push({ rule: String(w.rule || ''), why: String(w.why || '') });
    }
    const kept = list.slice(-MAX_PENDING);
    this.store.set(agentId, kept);
    return kept.length;
  }

  /** Take everything pending for this agent and clear the slot. */
  take(agentId) {
    const list = this.store.get(agentId, []);
    if (!Array.isArray(list) || !list.length) return [];
    this.store.delete(agentId);
    return list;
  }

  peek(agentId) {
    const list = this.store.get(agentId, []);
    return Array.isArray(list) ? list : [];
  }
}

/**
 * Render pending warnings for the next prompt.
 *
 * Plain text, not another instruction language: the agent already has a
 * contract and a persona, and this is a note about what *it* did last time.
 * Empty string means nothing to inject, so the connector can concatenate
 * without a conditional.
 */
export function formatFeedback(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const lines = list.map((w) => '- ' + (w.why || w.rule || '上一条回复被规则提醒'));
  return '【上一次回复被规则提醒 — 下一条请按这个改】\n' + lines.join('\n') + '\n\n';
}
