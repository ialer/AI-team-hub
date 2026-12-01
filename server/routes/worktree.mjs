/**
 * Worktree registry endpoints.
 *
 * The payload is a name plus the convention each connector follows to place it.
 * Clients must not treat the hub's own filesystem as authoritative for this.
 */
import { sendJson } from '../http.mjs';
import { nameFor, list, has } from '../worktree/index.mjs';

export function createWorktreeRoutes(ctx) {
  const { config, log } = ctx;

  return async function worktreeRoutes(req, res, url, p) {
    if (p === '/api/worktree' && req.method === 'GET') {
      sendJson(res, 200, { worktrees: list(config) });
      return true;
    }

    const m = /^\/api\/worktree\/([^/]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const agentId = decodeURIComponent(m[1]);
      if (!has(config, agentId)) { sendJson(res, 404, { error: 'no such agent' }); return true; }
      log.line(`worktree name resolved for ${agentId}`);
      sendJson(res, 200, {
        agentId,
        name: nameFor(agentId),
        // Where the *connector* is expected to put it. Illustrative only: the
        // real path depends on the machine the agent runs on.
        connectorPath: `~/.ath/worktrees/${nameFor(agentId)}`,
      });
      return true;
    }

    return false;
  };
}
