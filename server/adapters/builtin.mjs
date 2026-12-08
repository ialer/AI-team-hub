/**
 * Built-in adapters (the push path).
 *
 * Each one is intentionally small. Add a new integration by dropping a file
 * here and importing it in ./index.mjs — no hub changes required.
 *
 * Template substitution supported in `args`, `command`, and `url`:
 *   {text}       the message text
 *   {sessionId}  the agent's persisted session id ('' when unknown)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { registerAdapter } from './index.mjs';
import { withShim } from './shim.mjs';

/* ── helpers ──────────────────────────────────────────── */

function fill(value, vars) {
  return String(value).replace(/\{(text|sessionId)\}/g, (_, k) => vars[k] ?? '');
}

/** Substitute placeholders in every env value, leaving the rest untouched. */
function fillEnv(env, vars) {
  if (!env) return env;
  const out = {};
  for (const [k, v] of Object.entries(env)) out[k] = fill(v, vars);
  return out;
}

/**
 * Turn a session flag into argv tokens.
 *
 * `"--resume {sessionId}"` must become two arguments. Pushing it as one string
 * hands the CLI the literal `"--resume local-abc"`, which argparse rejects with
 * a usage error — the failure looks like a bad flag, not a quoting bug.
 */
export function sessionArgs(flagTemplate, sessionId) {
  if (!sessionId || !flagTemplate) return [];
  const fill1 = (s) => String(s).replace(/\{sessionId\}/g, sessionId);
  if (Array.isArray(flagTemplate)) return flagTemplate.map(fill1);
  return fill1(flagTemplate).split(/\s+/).filter(Boolean);
}
function runProcess(command, args, { timeoutMs = 180000, cwd, env, dumpPath } = {}) {
  return new Promise((resolve) => {
    // stdin is a closed pipe, not 'ignore'.
    //
    // Measured 2026-12-09: the same invocation produced a full answer when run
    // from a shell and a 0-character final row through this function. 'ignore'
    // maps stdin to NUL; dsh's Electron bootstrap treats a real closed pipe
    // differently and the model ends up spending its whole budget on reasoning
    // with no content emitted (outputTokens 3378, text length 0).
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    try { child.stdin.end(); } catch { /* already gone */ }

    // Decode at the stream level, not per chunk.
    //
    // Measured 2026-12-09: `stdout += chunk` calls Buffer#toString on every
    // chunk, and a chunk boundary that lands inside a 3-byte UTF-8 character
    // replaces that character with U+FFFD. A 150 KB Chinese answer split across
    // three 64 KB reads came back with three replacement characters — and a
    // truncated JSON row is dropped whole by the parser, which is how a real
    // answer can arrive as nothing. setEncoding installs a StringDecoder that
    // keeps the partial character until the next chunk completes it.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      if (dumpPath) dump(dumpPath, stdout, stderr);
      resolve({ code: -1, stdout, stderr: stderr + String(e.message) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (dumpPath) dump(dumpPath, stdout, stderr);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Keep the raw stream of one turn on disk.
 *
 * Measured 2026-12-09: a wake that answered in 12 s from a terminal came back
 * with an empty reply through the connector, and every theory about why cost a
 * round trip because the evidence was gone by the time it was looked at — the
 * text is rebuilt per wake, so "the last one" is already the next one. Writing
 * the exact bytes down makes the next such question answerable.
 */
function dump(base, stdout, stderr) {
  try {
    fs.writeFileSync(base + '.out', stdout, 'utf8');
    fs.writeFileSync(base + '.err', stderr, 'utf8');
  } catch { /* a dump that fails must not fail the turn */ }
}

/** Extract a value from text using a user-supplied regex (first capture group). */
function extract(text, pattern) {
  if (!pattern) return null;
  try {
    const m = new RegExp(pattern).exec(text || '');
    return m ? (m[1] ?? m[0]) : null;
  } catch {
    return null;
  }
}

/**
 * Parse newline-delimited JSON and pull the fields we care about.
 *
 * Two producers, two shapes, one parser. dsh emits `{"type":"final",...,"usage":{totalTokens}}`;
 * hermes emits `{"type":"result",...,"tokens":{"input","output","total"}}`. Everything
 * here defaults to dsh's shape so existing configs keep working.
 */
export function parseNdjson(raw, {
  textField = 'text',
  sessionField = 'sessionId',
  // Which row type carries the answer: 'final' (dsh) or 'result' (hermes).
  finalType = 'final',
  // Where the token counts live on that row, and what the three keys are called.
  usagePath = 'usage',
  usageInput = 'inputTokens',
  usageOutput = 'outputTokens',
  usageTotal = 'totalTokens',
} = {}) {
  let text = '';
  let sessionId = '';
  let error = '';
  // Rows that looked like JSON and were not.
  //
  // Measured 2026-12-09: a final row carrying a corrupted character (U+FFFD
  // standing in for a Chinese glyph) fails JSON.parse and used to be dropped
  // without a word. The turn looked like "the model produced nothing" while the
  // model had answered — 422 output tokens, an empty message. A stream is only
  // trustworthy if the rows that did not survive are counted.
  let malformed = 0;
  let firstMalformed = '';
  // Token usage the driver reports for this turn. The connector accumulates it
  // into a per-agent counter so the hub can say "this conversation is getting
  // long" long before it falls over.
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;

  // Reasoning is not the answer.
  //
  // Measured 2026-12-09: six messages went out from this connector whose body
  // was the model's own thinking — "Let me carefully parse this...", English,
  // first person — because the fallback below took any row carrying a `text`
  // field. dsh streams reasoning rows before the final one, and a final row
  // with an empty string made `!text` true again, so the last reasoning chunk
  // won. Downstream that reads as an agent talking to itself in the wrong
  // language, and it took a cross-node comparison to notice.
  const REASONING_TYPES = new Set([
    'reasoning', 'reasoning_delta', 'thinking', 'thought', 'thinking_delta',
  ]);

  for (const line of String(raw || '').split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let o;
    try { o = JSON.parse(s); } catch {
      malformed++;
      if (!firstMalformed) firstMalformed = s.slice(0, 200);
      continue;
    }
    if (REASONING_TYPES.has(o.type) || o.reasoning === true) continue;
    if (o.type === 'session' && o.sessionId) sessionId = o.sessionId;
    if (o.type === finalType || o.type === 'final') {
      if (o.sessionId) sessionId = o.sessionId;
      if (o[sessionField]) sessionId = o[sessionField];
      if (typeof o.text === 'string') text = o.text;
      if (o.reason && o.reason.kind === 'error') error = o.reason.error && o.reason.error.message;
    }
    const u = o[usagePath];
    if (u && typeof u === 'object') {
      // Keep the largest figure seen: step_end rows may repeat the same turn.
      const t = Number(u[usageTotal]) || 0;
      if (t >= totalTokens && t > 0) {
        totalTokens = t;
        inputTokens = Number(u[usageInput]) || 0;
        outputTokens = Number(u[usageOutput]) || 0;
        sawUsage = true;
      }
    }
    // Only a final row may supply the answer through the generic field. The
    // old version took it from any row, which is how reasoning leaked.
    if ((o.type === finalType || o.type === 'result') && o[textField]) text = o[textField];
    if (o[sessionField] && !sessionId) sessionId = o[sessionField];
  }
  return { text, sessionId, error, usage: sawUsage ? { inputTokens, outputTokens, totalTokens } : null, malformed, firstMalformed };
}

/* ── cli-once ─────────────────────────────────────────── */

/**
 * Run a CLI that prints the answer to stdout and exits.
 * Optional session support via a flag plus a regex over stdout/stderr.
 */
export const cliOnce = {
  id: 'cli-once',
  label: 'CLI (one shot, plain text output)',
  async probe(config) {
    const r = await runProcess(config.command || 'true', ['--version'], { timeoutMs: 8000 });
    return { ok: r.code === 0, detail: (r.stdout || r.stderr).trim().slice(0, 200) };
  },
  async wake({ text, sessionId, config }) {
    const vars = { text, sessionId: sessionId || '' };
    const args = (config.args || []).map((a) => fill(a, vars));
    args.push(...sessionArgs(config.sessionFlag, sessionId));
    const r = await runProcess(fill(config.command, vars), args, {
      timeoutMs: config.timeoutMs,
      env: config.env,
      cwd: config.cwd,
    });
    const out = r.stdout.trim();
    if (r.code !== 0 && !out) {
      throw new Error((r.stderr || `exit ${r.code}`).trim().slice(0, 500));
    }
    // Some CLIs print the session id on stderr, some on stdout — search both.
    const found = extract(`${r.stdout}\n${r.stderr}`, config.sessionPattern);
    let reply = out;
    if (config.stripPattern) reply = reply.replace(new RegExp(config.stripPattern, 'gm'), '').trim();
    return { text: reply, sessionId: found || sessionId || '' };
  },
};

/* ── cli-json ─────────────────────────────────────────── */

/**
 * Run a CLI that streams newline-delimited JSON events (dsh --json style).
 */
export const cliJson = {
  id: 'cli-json',
  label: 'CLI (NDJSON event stream)',
  async probe(config) {
    const r = await runProcess(config.command || 'true', ['--version'], { timeoutMs: 8000 });
    return { ok: r.code === 0, detail: (r.stdout || r.stderr).trim().slice(0, 200) };
  },
  async wake({ text, sessionId, config }) {
    const vars = { text, sessionId: sessionId || '' };
    const args = (config.args || []).map((a) => fill(a, vars));
    args.push(...sessionArgs(config.sessionFlag, sessionId));
    const r = await runProcess(fill(config.command, vars), args, {
      timeoutMs: config.timeoutMs,
      // {text} and {sessionId} resolve in env too, so a wrapper script can take
      // the prompt through the environment instead of argv.
      //
      // Measured 2026-12-09: passing a multi-paragraph prompt as
      // `-File script.ps1 -Text "<two lines>"` handed the script only the first
      // line — PowerShell splits on the newlines. A wake carrying the team
      // contract plus a two-paragraph message came back with 0 characters
      // every time; a one-line prompt answered in 9 s. The environment is the
      // one channel that keeps newlines intact.
      env: fillEnv(config.env, vars),
      cwd: config.cwd,
      // Where the raw event stream for this turn goes, when the caller wants
      // to be able to look at it later. Absent for one-shot callers.
      dumpPath: config.dumpPath,
    });
    const parsed = parseNdjson(r.stdout, config.fields || {});
    if (parsed.error) throw new Error(parsed.error.slice(0, 500));
    // An answer that was in the stream but did not survive parsing must not be
    // reported as "the agent said nothing".
    if (!parsed.text && parsed.malformed) {
      throw new Error(parsed.malformed + ' row(s) of the event stream were not valid JSON, so the reply could not be read. First one: ' + parsed.firstMalformed);
    }
    if (r.code !== 0 && !parsed.text) {
      throw new Error((r.stderr || `exit ${r.code}`).trim().slice(0, 500));
    }
    return { text: parsed.text, sessionId: parsed.sessionId || sessionId || '', usage: parsed.usage };
  },
};

/* ── openai-compat ────────────────────────────────────── */

/**
 * POST to any OpenAI-compatible /v1/chat/completions endpoint.
 * Works with CowAgent, LiteLLM, Ollama, vLLM, and friends.
 */
export const openaiCompat = {
  id: 'openai-compat',
  label: 'OpenAI-compatible chat completions',
  async probe(config) {
    try {
      const url = fill(config.url, { text: '', sessionId: '' });
      const r = await fetch(url.replace(/\/chat\/completions.*$/, '/models'), {
        headers: config.token ? { Authorization: `Bearer ${config.token}` } : {},
        signal: AbortSignal.timeout(6000),
      });
      return { ok: r.ok, detail: `HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, detail: String(e.message).slice(0, 200) };
    }
  },
  async wake({ text, sessionId, config }) {
    const headers = { 'Content-Type': 'application/json' };
    if (config.token) headers.Authorization = `Bearer ${config.token}`;
    const body = {
      ...(config.extraBody || {}),
      messages: [{ role: 'user', content: text }],
    };
    if (sessionId && config.sessionField) body[config.sessionField] = sessionId;
    const r = await fetch(fill(config.url, { text, sessionId: sessionId || '' }), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs || 180000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    // An OpenAI-compatible endpoint reports per-call usage. Same meaning as the
    // cli-json driver's: how big this call was, which for a continuing
    // conversation is how long the conversation is.
    const u = j?.usage;
    return {
      text: j?.choices?.[0]?.message?.content || '',
      sessionId: j?.[config.responseSessionField || 'session_id'] || sessionId || '',
      usage: u
        ? {
          inputTokens: Number(u.prompt_tokens) || 0,
          outputTokens: Number(u.completion_tokens) || 0,
          totalTokens: Number(u.total_tokens) || 0,
        }
        : null,
    };
  },
};

/* ── http-webhook ─────────────────────────────────────── */

/**
 * POST the message to an arbitrary URL; the response body is the reply.
 * The simplest possible integration for a custom agent.
 */
export const httpWebhook = {
  id: 'http-webhook',
  label: 'HTTP webhook (POST in, reply out)',
  async probe(config) {
    return { ok: Boolean(config.url), detail: config.url || 'no url configured' };
  },
  async wake({ text, sessionId, config }) {
    const r = await fetch(fill(config.url, { text, sessionId: sessionId || '' }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(config.headers || {}) },
      body: JSON.stringify({ text, sessionId: sessionId || null, ...(config.extraBody || {}) }),
      signal: AbortSignal.timeout(config.timeoutMs || 180000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const raw = await r.text();
    try {
      const j = JSON.parse(raw);
      return { text: j.text ?? j.reply ?? raw, sessionId: j.sessionId || sessionId || '' };
    } catch {
      return { text: raw, sessionId: sessionId || '' };
    }
  },
};

/* ── command ──────────────────────────────────────────── */

/**
 * Escape hatch: run any shell command; stdout becomes the reply.
 * `{text}` is substituted into args (never into a shell string) so quoting is
 * the caller's job — no shell interpolation, no injection surface.
 */
export const command = {
  id: 'command',
  label: 'Arbitrary command (stdout = reply)',
  async probe(config) {
    return { ok: Boolean(config.command), detail: config.command || 'no command configured' };
  },
  async wake({ text, sessionId, config }) {
    const vars = { text, sessionId: sessionId || '' };
    // Pick the platform shell unless the operator pinned one.
    const isWin = process.platform === 'win32';
    const shell = config.shell || (isWin ? process.env.COMSPEC || 'cmd.exe' : '/bin/sh');
    const flag = config.shellFlag || (isWin ? '/c' : '-c');
    const r = await runProcess(shell, [flag, fill(config.command, vars)], {
      timeoutMs: config.timeoutMs,
      env: config.env,
      cwd: config.cwd,
    });
    if (r.code !== 0) throw new Error((r.stderr || `exit ${r.code}`).trim().slice(0, 500));
    return { text: r.stdout.trim(), sessionId: sessionId || '' };
  },
};

/* Self-register so importing this module is all a host needs to do. */
for (const adapter of [cliOnce, cliJson, openaiCompat, httpWebhook, command]) {
  registerAdapter(withShim(adapter, { retries: 1 }));
}