/**
 * Split a message into per-agent segments.
 *
 * Before this existed, a message that mentioned two agents sent the *whole*
 * text to both, leaving each to guess which half was theirs. Now the default
 * delivery is only that agent's slice; the full text stays available as
 * `fullText` for anyone who needs the wider context.
 *
 * Rules, in order:
 *   1. Two or more mentions -> split at each *line-leading* `@agent`; a token
 *      inside a sentence is content, not an address. The trailing block with no
 *      mention of its own becomes part of the preceding agent's slice.
 *   2. Exactly one mention  -> the whole text is that agent's segment (this is
 *      what every existing message already does, so nothing changes).
 *   3. No mentions          -> no segments at all; nobody was addressed.
 */

/**
 * @param {string} text raw message text
 * @param {string[]} mentions resolved agent ids, in the order they appear
 * @param {{id:string,name?:string}[]} [agents] roster, so a @token written as a
 *        display name ("@宁汐") maps back to its id ("ningxi"). Without it only
 *        literal ids are matched.
 * @returns {{agentId: string, text: string}[]}
 */
export function parseSegments(text, mentions, agents) {
  const raw = String(text == null ? '' : text);
  const ids = Array.isArray(mentions) ? mentions.filter(Boolean) : [];
  if (ids.length === 0) return [];
  if (ids.length === 1) return [{ agentId: ids[0], text: raw }];

  // token -> id, covering both the id and the display name, so "@宁汐" and
  // "@ningxi" both resolve. Longest alias first is unnecessary here: the regex
  // already consumed one token per occurrence.
  const alias = new Map();
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || !a.id) continue;
    alias.set(String(a.id).toLowerCase(), a.id);
    if (a.name) alias.set(String(a.name).toLowerCase(), a.id);
  }
  for (const id of ids) alias.set(String(id).toLowerCase(), id);

  const aliasRe = /@([\p{L}\p{N}_-]+)/gu;
  const hits = [];
  let m;
  while ((m = aliasRe.exec(raw)) !== null) {
    // Only a line-leading token opens a section.
    //
    // Measured 2026-12-08 on hub message #929: every @token in the body was
    // treated as a boundary, so each addressee got the fragment between two
    // in-line mentions. ningyao received the single character "后" while the
    // stored message was 704 characters — and her own receipt, which quoted a
    // mention, was the thing that cut her off.
    //
    // A quoted line (`> @ningwei …`) is excluded by the same test: its prefix
    // is not whitespace. A fenced code block is *not* excluded — a fence line
    // starts with ``` and the line under it is line-leading — so a mention
    // inside a fence still splits. That belongs to the block/quote patch, which
    // builds on this one; docs/ADDRESSING.md records the ownership.
    const lineStart = raw.lastIndexOf('\n', m.index - 1) + 1;
    if (raw.slice(lineStart, m.index).trim() !== '') continue;
    hits.push({ start: m.index, end: m.index + m[0].length, token: m[1] });
  }

  const segments = [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const id = alias.get(h.token.toLowerCase());
    if (!id) continue;                       // an unknown or non-agent @token
    const from = h.end;                      // start right after the @token
    const to = i + 1 < hits.length ? hits[i + 1].start : raw.length;
    const slice = raw.slice(from, to).trim();
    if (!slice) continue;                    // "@a @b" with nothing between
    const prev = segments.find((s) => s.agentId === id);
    if (prev) { prev.text = prev.text + '\n' + slice; continue; }
    segments.push({ agentId: id, text: slice });
  }

  if (!segments.length) return [{ agentId: ids[0], text: raw }];
  return segments;
}

/**
 * True when a message mentions more than one agent, i.e. when splitting
 * applies. Kept separate so callers do not have to count mentions themselves.
 */
export function isMultiAddress(mentions) {
  return Array.isArray(mentions) && mentions.length > 1;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Say when a message looks like it addressed someone and did not.
 *
 * Measured 2026-12-09: someone wrote "现在几点" with no @ and waited a minute for
 * an answer that was never coming — the message reached the room and woke
 * nobody, and nothing in the response said so. The reverse case exists too: an
 * @ inside a code block is masked on purpose, but the person who wrote it still
 * believes they called that agent.
 *
 * Two reasons, kept apart because they are different mistakes:
 *   quoted  — the text does contain @token, but it sits in a fence or a quote
 *             line and was deliberately not treated as an address
 *   no-at   — the name appears as plain prose; nobody was addressed at all
 *
 * @returns {{agentId:string, token:string, reason:'quoted'|'no-at', message:string}[]}
 */
export function addressingHint(text, mentions, agents) {
  const raw = String(text == null ? '' : text);
  const addressed = new Set(Array.isArray(mentions) ? mentions : []);
  const out = [];
  const seen = new Set();
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || !a.id || a.enabled === false) continue;
    if (addressed.has(a.id)) continue;
    const tokens = a.name ? [String(a.name), a.id] : [a.id];
    for (const token of tokens) {
      const key = a.id + '\u0000' + token;
      if (seen.has(key)) continue;
      seen.add(key);

      // Word boundaries only make sense for ASCII tokens. Chinese has no word
      // separator: "宁瑶那边" is a name followed by a word, and a trailing
      // boundary test would miss it — which is exactly the case this warning
      // exists for. So ASCII tokens get strict boundaries, CJK tokens are
      // matched literally and accept the occasional false positive.
      const ascii = /^[\x20-\x7E]+$/.test(token);
      const atRe = ascii
        ? new RegExp('@' + escapeRe(token) + '(?![A-Za-z0-9_-])', 'i')
        : new RegExp('@' + escapeRe(token));
      const bareRe = ascii
        ? new RegExp('(?<![A-Za-z0-9_.@-])' + escapeRe(token) + '(?![A-Za-z0-9_-])', 'i')
        : new RegExp(escapeRe(token));

      if (atRe.test(raw)) {
        out.push({
          agentId: a.id, token, reason: 'quoted',
          message: '正文里的 @' + token + ' 在代码块或引用行内，按规则不算提及，本条不会唤醒 ' + token,
        });
        break;
      }
      if (bareRe.test(raw)) {
        out.push({
          agentId: a.id, token, reason: 'no-at',
          message: '正文提到 ' + token + ' 但没有 @，本条只发给看得见房间的人，不会唤醒 ' + token,
        });
        break;
      }
    }
  }
  return out;
}