/**
 * Check an agent's reply before it becomes a message.
 *
 * The team contract has carried rules since v2026.11.26-2, but every one of them
 * was `check: manual` — a sentence the model is asked to honour. Measured
 * 2026-12-09: the rules that could have been checked were being broken in
 * public, and the only feedback was another sentence. This module turns the
 * mechanically decidable ones into code.
 *
 * What it will never do: judge whether the answer is right, whether it has
 * evidence, whether the tone fits. Those need to read the content. What it can
 * do is the shape — who gets woken, and how long a chat message is.
 *
 * Two actions:
 *   fix    change the text before it is stored (nothing is lost, no retry)
 *   warn   store it, and say what is off (visible, not blocking)
 *
 * Nothing here rejects yet. A gate that blocks a colleague's "收到" is worse
 * than the problem it solves; warnings run first, and the numbers decide.
 */
import { createMentionResolver } from './mentions.mjs';

/** Reply depth past which a replyTo no longer wakes anyone (see hub.replyDepth). */
export const DEFAULT_DEPTH_LIMIT = 3;
/** A chat message long enough to be a document belongs on the shelf, not in a bubble. */
export const DEFAULT_MAX_CHARS = 1500;

/**
 * @param {object} opts
 * @param {string} opts.text        the reply the agent wants to send
 * @param {object|null} opts.source the message being answered (msgId resolved)
 * @param {number} opts.depth       reply depth this reply would have
 * @param {number} [opts.limit]     maxReplyWakeDepth
 * @param {number} [opts.maxChars]
 * @param {Array}  [opts.agents]    roster, so "@宁瑶" counts as addressing ningyao
 * @returns {{text: string, fixed: object|null, warnings: object[]}}
 */
export function checkReply({
  text,
  source,
  depth = 0,
  limit = DEFAULT_DEPTH_LIMIT,
  maxChars = DEFAULT_MAX_CHARS,
  agents = [],
  noWake = false,
}) {
  let out = String(text == null ? '' : text);
  let fixed = null;
  const warnings = [];

  // A failure notice (or anything else explicitly marked noWake) must not be
  // turned into an address. Measured 2026-12-09: a driver error reply went out
  // as "⚠️ 处理失败…", this rule prepended @ningyao in a deep thread, ningyao
  // answered, which woke the failed agent again — 45 identical messages at
  // 25 s intervals until the connector was stopped. A notice is not a turn.
  if (noWake) return { text: out, fixed: null, warnings: [] };

  // 1. Past the depth limit the reply button stops waking the author, so the
  //    agent should address them explicitly. Measured 2026-12-09: the hub
  //    logged "no implicit wake for ningyao: reply chain 11 deep (limit 3)" a
  //    dozen times in one evening — stored, quoted, delivered nowhere.
  //
  //    Warned, never rewritten. The first version prepended @recipient itself,
  //    which turned two separate incidents into infinite loops:
  //      2026-12-09  a failure notice re-woke its author 45 times
  //      2026-12-11  three agents exchanged 78 "@someone 。" messages, each one
  //                  auto-addressed by this rule, until a person stopped it
  //    Ningyao diagnosed it herself (#1287): "even when I write 静默, you still
  //    get woken, because the connector adds @ by rule, not because I replied".
  //    Adding an address decides who gets woken — that decision belongs to the
  //    agent that wrote the message, not to a rule.
  const recipient = source && source.from && source.from !== 'human' ? source.from : null;
  if (recipient && depth >= limit) {
    const addressed = createMentionResolver(agents)(out).includes(recipient);
    if (!addressed) {
      warnings.push({
        rule: 'reply-depth-needs-mention',
        depth,
        limit,
        recipient,
        why:
          '回复深度 ' + depth + ' 超过上限 ' + limit + '，回复按钮在这个深度不再唤醒对方；' +
          '若确实要 ' + recipient + ' 看到，请自己在正文里 @ 它',
      });
    }
  }

  // 2. Length. Not a rejection: the agent wrote what it wrote, and cutting it
  //    would lose content. Say it so the next turn is shorter.
  if (out.length > maxChars) {
    warnings.push({
      rule: 'reply-length',
      length: out.length,
      limit: maxChars,
      why: '单条回复 ' + out.length + ' 字，超过 ' + maxChars + ' 字。聊天里读不完，建议拆条或写工作台后只报结论与链接',
    });
  }

  return { text: out, fixed, warnings };
}
