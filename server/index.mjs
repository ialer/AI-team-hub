#!/usr/bin/env node
/**
 * AI Team Hub — HTTP entry point.
 *
 * No framework, no build step: `node server/index.mjs` is the whole deployment.
 * The instances live in ./context.mjs; the routes live in ./routes/*. This file
 * only wires them together: static → routes → 404, then starts listening.
 */
import http from 'node:http';
import { sendJson, serveStatic } from './http.mjs';
import { PROTO, SUPPORTED, readProto, negotiate, buildManifest } from './proto.mjs';
import { createContext } from './context.mjs';
import { createHumanRoutes } from './routes/human.mjs';
import { createAgentRoutes } from './routes/agent.mjs';
import { createMediaRoutes } from './routes/media.mjs';
import { createAdminRoutes } from './routes/admin.mjs';
import { createDiscussionRoutes } from './routes/discussions.mjs';
import { createWorkspaceRoutes } from './routes/workspace.mjs';
import { createWorktreeRoutes } from './routes/worktree.mjs';
import { attachRealtime } from './realtime.mjs';

const ctx = createContext();
const { config, log } = ctx;

// One workspace per configured agent. Created before the server listens so
// the first hello can hand out a path that already exists.
import { ensure } from './worktree/index.mjs';
for (const agent of config.agents) ensure(agent.id);

// Cron rules live in dataDir; a broken rule must not stop the hub from serving.
import { Scheduler } from './scheduler/index.mjs';
const scheduler = new Scheduler({ hub: ctx.hub, surfaces: ctx.surfaces, log }, config.dataDir);
ctx.scheduler = scheduler;

// Order matters only where paths overlap; across these groups they do not.
const routes = [
  createHumanRoutes(ctx),
  createAgentRoutes(ctx),
  createMediaRoutes(ctx),
  createAdminRoutes(ctx),
  createDiscussionRoutes(ctx),
  createWorkspaceRoutes(ctx),
  createWorktreeRoutes(ctx),
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    // Protocol negotiation happens before anything else, so a client that asks
    // for a version this hub does not speak learns it immediately instead of
    // getting a 200 it will misread. No header at all means a pre-negotiation
    // client: leave it exactly as it was.
    const requested = readProto(req);
    const negotiation = negotiate(requested);
    if (!negotiation.ok) {
      return sendJson(res, 426, {
        error: `unsupported protocol version ${requested}`,
        requested: Number.isNaN(requested) ? String(req.headers['x-ath-proto']) : requested,
        supported: [...SUPPORTED],
      });
    }
    // Always answer with the version actually in use, so a client can discover
    // it without a round trip to /api/manifest.
    res.setHeader('X-ATH-Proto', String(PROTO));

    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(config.publicDir, req, res, p);

    // Liveness/readiness probe for external monitors: cheap, no auth, no writes.
    if (p === '/api/health' && req.method === 'GET') {
      const agents = ctx.registry.publicView();
      const online = Object.values(agents).filter((a) => a.online).length;
      return sendJson(res, 200, {
        ok: true,
        version: config.version || '0.5.0',
        agents: Object.keys(agents).length,
        online,
        uptimeSec: Math.round(process.uptime()),
      });
    }

    // Capability discovery: what wire version, how to reach it, what it can do.
    // Public by design — it holds no secrets and no per-agent state.
    if (p === '/api/manifest' && req.method === 'GET') {
      return sendJson(res, 200, buildManifest(config));
    }

    for (const route of routes) {
      if (await route(req, res, url, p)) return;
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) log.line(`error ${req.method} ${p}: ${e.stack || e.message}`);
    return sendJson(res, status, { error: String(e.message || e) });
  }
});

server.listen(config.port, config.host, () => {
  log.line(`AI Team Hub listening on http://${config.host}:${config.port}`);
  log.line(`agents: ${config.agents.map((a) => `${a.id}(${a.mode})`).join(', ') || 'none configured'}`);
  if (!config.adminToken) log.line('WARNING: no adminToken set — agent tokens cannot be verified');
  // Start the clock only once the hub can actually serve what a rule produces.
  scheduler.start();
});

attachRealtime(server, ctx);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log.line(`received ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}