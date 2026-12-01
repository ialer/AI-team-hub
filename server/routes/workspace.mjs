/**
 * Workspace API routes.
 */

import { ensure, list, getIndex, saveIndex } from '../workspace/index.mjs';

export function createWorkspaceRoutes(ctx) {
  const { config, log } = ctx;

  return async function workspaceRoutes(req, res, url, p) {
    // GET /api/workspace — 列出所有工作区
    if (p === '/api/workspace' && req.method === 'GET') {
      const agents = list();
      return res.end(JSON.stringify({ workspaces: agents }));
    }

    // GET /api/workspace/:agentId — 获取工作区信息
    const match = p.match(/^\/api\/workspace\/([^/]+)$/);
    if (match && req.method === 'GET') {
      const agentId = match[1];
      const w = ensure(agentId);
      return res.end(JSON.stringify({
        agentId,
        private: w.private,
        shared: w.shared,
      }));
    }

    return false;
  };
}
