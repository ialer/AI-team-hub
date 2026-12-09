/**
 * Team contract: a single authoritative document the hub hands to every agent
 * on connect. Agents render it into their context; the hub tracks who is on
 * which version, so a stale or failed sync is visible instead of silent.
 *
 * File format: plain Markdown with a tiny header:
 *   ---
 *   version: 2026.11.25-1
 *   rules:
 *     - id: reply-must-mention
 *       scope: all
 *       statement: 回复任务方时必须 @ 原对象
 *       check: manual
 *   ---
 *   ...contract body...
 *
 * `version` is a human bump; `sha256` is computed over the body at load time.
 * The `rules` list is optional: a contract without it still works, it simply
 * has nothing for an agent to read programmatically or self-check against.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { JsonStore } from './store.mjs';

const HEADER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?/;
// No ^ anchor: indented fields inside a list item must match too.
const KV_RE = /([A-Za-z0-9_-]+):\s*(.*)$/;

/**
 * Read the small YAML-ish header without pulling in a parser. Only the shapes
 * the contract actually uses are understood:
 *   key: value
 *   key:
 *     - id: x
 *       field: y
 * Anything else is ignored, so a malformed header degrades to "no metadata"
 * instead of breaking the whole contract.
 */
function parseHeader(raw) {
  const m = HEADER_RE.exec(raw);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta = {};
  const lines = m[1].split('\n');
  let listKey = null;
  let item = null;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const listItem = /^\s*-\s+(.*)$/.exec(line);

    // A new list entry starts an item; the fields that follow belong to it.
    if (listItem) {
      item = {};
      (meta[listKey || 'items'] = meta[listKey || 'items'] || []).push(item);
      const kv = KV_RE.exec(listItem[1]);
      if (kv) item[kv[1]] = kv[2].trim();
      continue;
    }

    const kv = KV_RE.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const value = kv[2];
    // Indented fields inside a list item are that item's own keys.
    if (item && /^\s+/.test(line)) { item[key] = value.trim(); continue; }
    if (!value) { listKey = key; item = null; continue; }   // a list follows
    listKey = null;
    item = null;
    meta[key] = value.trim();
  }
  return { meta, body: raw.slice(m[0].length).trim() };
}

export function createContract({ contractFile, dataDir, log }) {
  const acks = new JsonStore(dataDir, 'contract-acks.json', {});
  const checks = new JsonStore(dataDir, 'rule-checks.json', {});

  function load() {
    if (!contractFile || !fs.existsSync(contractFile)) {
      if (log) log.line('contract: no file at ' + contractFile);
      return null;
    }
    const raw = fs.readFileSync(contractFile, 'utf8');
    const { meta, body } = parseHeader(raw);
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    const rules = (Array.isArray(meta.rules) ? meta.rules : [])
      .filter((r) => r && r.id)
      .map((r) => ({
        id: String(r.id),
        scope: r.scope ? String(r.scope) : 'all',
        statement: r.statement ? String(r.statement) : '',
        check: r.check ? String(r.check) : 'manual',
        // What the check does when it fires. Carried through so the panel and an
        // agent reading /api/contract/rules can see that a rule is enforced
        // rather than merely stated — "check: auto" without an action would be
        // half a promise.
        ...(r.action ? { action: String(r.action) } : {}),
        ...(r.predicate ? { predicate: String(r.predicate) } : {}),
      }));
    return {
      version: meta.version ? String(meta.version).trim() : 'unversioned',
      sha256,
      text: body,
      rules,
    };
  }

  let current = load();
  if (current && log) {
    log.line('contract v' + current.version + ' (' + current.sha256.slice(0, 12) + ')'
      + (current.rules.length ? ' rules=' + current.rules.length : ''));
  }

  return {
    current() { return current; },
    reload() { current = load(); return current; },
    rules() { return current ? current.rules : []; },
    ack(agentId, version, sha256) { acks.set(agentId, { version, sha256, at: Date.now() }); },
    acks() { return acks.all(); },

    /**
     * Record an agent's self-check of one rule. `checks[ruleId][agentId]` keeps
     * the latest result per pair so the panel can show "3/5 checked" without
     * growing without bound.
     */
    check(ruleId, agentId, result) {
      const key = String(ruleId || '');
      const per = checks.get(key, {}) || {};
      per[agentId] = { ok: result && result.ok !== false, at: Date.now(), note: result && result.note ? String(result.note).slice(0, 200) : '' };
      checks.set(key, per);
      return per[agentId];
    },
    checks() { return checks.all(); },
  };
}