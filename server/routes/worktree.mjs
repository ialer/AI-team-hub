/**
 * Isolated agent directories (worktrees).
 *
 * Named `worktree` rather than `workspace` on purpose: this project
 * already calls the right-hand shelf a workspace, and one word for two
 * ideas is how the surfaces routes got overwritten once already.
 */
import { sendJson } from '../http.mjs';
import { ensure, list } from '../worktree/index.mjs';

export function createWorktreeRoutes(ctx) {
  const { log } = ctx;

  return async function worktreeRoutes(req, res, url, p) {
    if (p === '/api/worktree' && req.method === 'GET') {
      sendJson(res, 200, { worktrees: list() });
      return true;
    }

    const m = /^\/api\/worktree\/([^/]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const agentId = decodeURIComponent(m[1]);
      const w = ensure(agentId);
      log.line(`worktree resolved for ${agentId}`);
      sendJson(res, 200, { agentId, private: w.private, shared: w.shared });
      return true;
    }

    return false;
  };
}
