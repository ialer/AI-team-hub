/**
 * @-mention parsing.
 *
 * Two forms are recognised:
 *   @name   — matches an agent's display name or id (case-insensitive for ids)
 *   @all    — every enabled agent in the room
 *
 * Unknown mentions are ignored rather than waking nobody silently: the caller
 * can compare the returned list against what it expected.
 */

/**
 * Mask the regions that quote somebody else instead of addressing an agent:
 * fenced code blocks, inline code spans, and ">" quote lines.
 *
 * A receipt that pastes an earlier message must not wake everyone mentioned in
 * the paste. Measured 2026-12-08: quoted tokens re-woke ningwei twice (#831,
 * #850) — the receipt was addressed to the room and the quoted address inside
 * it was treated as a fresh one.
 *
 * A "---" separator is left alone on purpose: it marks a section, not a
 * quotation, so a real address under it still counts. That also means an
 * unquoted paste is not protected — the rule is "quote it with > or a fence",
 * and docs/MENTIONS.md says so.
 */
export function maskQuotedRegions(text) {
  let t = String(text || '');
  // A closed fence: from the opening line to the matching fence line.
  t = t.replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '$1');
  // An unterminated fence runs to the end of the message.
  t = t.replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*$/g, '$1');
  // Inline code spans, one line at most.
  t = t.replace(/`[^`\n]*`/g, '');
  // "> " quote lines, including an empty ">".
  t = t.replace(/(^|\n)[ \t]*>[^\n]*/g, '$1');
  return t;
}

/** Build a resolver from the agent list. Called once per message. */
export function createMentionResolver(agents) {
  const byAlias = new Map();
  for (const a of agents) {
    if (!a.enabled) continue;
    byAlias.set(a.id.toLowerCase(), a.id);
    if (a.name) byAlias.set(a.name.toLowerCase(), a.id);
  }

  return function resolve(text) {
    const found = new Set();
    // Left boundary: "a@ningyao" is an email address, not a mention. The
    // boundary class is ASCII-only on purpose, so a Chinese sentence running
    // straight into an address ("请@ningwei，确认") still resolves — CJK has no
    // word separator and treating it as one would lose real addresses.
    const re = /(?<![A-Za-z0-9_.@-])@([\p{L}\p{N}_-]+)/gu;
    // Mask ONCE, outside the loop. Passing a freshly built string to exec() on
    // every iteration resets where the search starts, so the second token of a
    // two-mention message is read against a different string than the first.
    const masked = maskQuotedRegions(text);
    let m;
    while ((m = re.exec(masked))) {
      const token = m[1].toLowerCase();
      if (token === 'all' || token === 'everyone' || token === '全体') {
        for (const a of agents) if (a.enabled) found.add(a.id);
        continue;
      }
      const id = byAlias.get(token);
      if (id) found.add(id);
    }
    return [...found];
  };
}

/** Strip mentions from text, e.g. for titles. */
export function stripMentions(text) {
  return String(text || '').replace(/@[\p{L}\p{N}_-]+/gu, '').trim();
}
