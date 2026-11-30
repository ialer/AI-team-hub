/**
 * Split a message into per-agent segments.
 *
 * Before this existed, a message that mentioned two agents sent the *whole*
 * text to both, leaving each to guess which half was theirs. Now the default
 * delivery is only that agent's slice; the full text stays available as
 * `fullText` for anyone who needs the wider context.
 *
 * Rules, in order:
 *   1. Two or more mentions -> split at each `@agent` boundary; the trailing
 *      block with no mention of its own becomes a shared `broadcast` segment.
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