/**
 * Protocol version negotiation and capability discovery.
 *
 * Two rules keep this safe to add to a deployment that is already running:
 *
 *   1. A client that says nothing is left alone. No `X-ATH-Proto` header means
 *      the pre-negotiation behaviour, byte for byte. Every connector already in
 *      the field keeps working without a redeploy.
 *   2. A client that asks for a version this hub does not speak gets a clear 426
 *      rather than a silent downgrade it would read as success and then
 *      misinterpret every payload after that.
 */

/** Protocol version this hub speaks. Bump only on a breaking wire change. */
export const PROTO = 1;

/** Every version this hub can serve. A client may ask for any of them. */
export const SUPPORTED = Object.freeze([PROTO]);

/** Header name, lowercased because that is how Node stores it. */
export const HEADER = 'x-ath-proto';

/**
 * Read the protocol version a client asked for.
 * @returns {number|null|NaN} null = client said nothing (legacy), NaN = garbage.
 */
export function readProto(req) {
  const raw = req.headers[HEADER];
  if (raw === undefined) return null;
  // A header whose value is only whitespace is the same as no header: HTTP
  // already trims field values, so this only matters for hand-built requests.
  const text = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (text === '') return null;
  const value = Number(text);
  return Number.isInteger(value) ? value : NaN;
}

/**
 * Decide whether a requested version can be served.
 * @returns {{ok: boolean, proto: number|null, requested?: number}}
 */
export function negotiate(requested) {
  if (requested === null) return { ok: true, proto: null };
  if (SUPPORTED.includes(requested)) return { ok: true, proto: requested };
  return { ok: false, proto: null, requested };
}

/**
 * Capability manifest. What a client needs to know before its first real call:
 * which wire version the hub speaks, how it can reach it, and what it will find.
 * Pure data — no secrets, no per-agent state, safe to serve without a token.
 */
export function buildManifest(config) {
  return {
    ok: true,
    name: 'ai-team-hub',
    version: config.version || '0.0.0',
    proto: PROTO,
    protos: [...SUPPORTED],
    transports: { poll: true, sse: true, ws: true },
    features: {
      addressing: true,
      replyTo: true,
      contract: true,
      contractRules: true,
      // The mechanically decidable part of the contract runs before a reply is
      // stored, and its warnings come back on the agent's next wake.
      replyRules: true,
      replyFeedback: true,
      persona: true,
      surfaces: true,
      dialogs: true,
      discussions: true,
      agentStream: true,
      tasks: true,
      sessions: true,
      worktree: true,
    },
    endpoints: {
      meta: {
        health: '/api/health',
        manifest: '/api/manifest',
        hub: '/api/hub',
        worktree: '/api/worktree',
      },
      human: {
        state: '/api/state',
        messages: '/api/messages',
        say: '/api/say',
        stream: '/api/stream',
        metrics: '/api/metrics',
        upload: '/api/upload',
        file: '/api/file/*',
      },
      agent: {
        hello: '/api/agent/hello',
        poll: '/api/agent/poll',
        reply: '/api/agent/reply',
        stream: '/api/agent/stream',
        contractAck: '/api/agent/contract-ack',
      },
      contract: {
        get: '/api/contract',
        rules: '/api/contract/rules',
        check: '/api/contract/check',
      },
      media: {
        surfaces: '/api/surfaces',
        surface: '/api/surface/*',
        dialogs: '/api/dialogs',
        discussions: '/api/discussions',
      },
      admin: {
        invites: '/api/admin/invites',
        grant: '/api/admin/grant',
        join: '/api/join',
        instructions: '/api/join/instructions',
        agents: '/api/admin/agents/*',
        adapters: '/api/adapters',
      },
    },
    limits: {
      bodyBytes: 1_000_000,
      pollTimeoutSec: config.pollTimeout,
      streamIdleTimeoutSec: config.streamIdleTimeout,
      contextWindow: config.contextWindow,
      wakeTimeoutSec: config.wakeTimeout,
      // A connector reports its conversation's token total in hello and reply;
      // past sessionWarnRatio of this budget the hub advises wrapping up.
      // Zero means "not configured" — always a number, never an absent key.
      sessionTokenBudget: Number(config.sessionTokenBudget) || 0,
    },

    // Features whose contract is not visible from an endpoint alone. A client
    // that only reads `endpoints` would never learn these exist.
    sessions: {
      store: 'data/sessions.json',
      key: 'one session per (agent, scope); scope is "main" or "task:<taskId>"',
      why: 'a task wake and an operator message must not fight over one conversation',
      endpoints: ['GET /api/agent/sessions', 'POST /api/agent/session/reset'],
      explained: 'docs/SESSIONS.md',
    },
    tasks: {
      store: 'data/tasks.json',
      states: 'submitted / working / input-required / completed / failed / canceled / rejected',
      accepts: 'a task may carry an accept command; it completes only when that command succeeds',
      explained: 'docs/TASKS.md',
    },
    worktree: {
      // The hub publishes a name; the connector resolves it on its own machine,
      // because the hub cannot know where that machine keeps its files.
      publishedName: 'the agent id',
      connectorPath: '~/.ath/worktrees/<agentId>',
      explained: 'docs/WORKTREE.md',
      appliesTo: 'drivers that run on the connector machine',
      doesNotApplyTo: 'docker exec drivers — the container is already the isolation boundary',
      note: 'a hub-side absolute path would not exist on a remote connector',
    },
  }
}
