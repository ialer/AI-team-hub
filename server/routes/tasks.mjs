import { sendJson, readBody, authenticateAgent } from '../http.mjs';

/**
 * Tasks: create, inspect, and move state.
 *
 * Reads are open like the rest of the human API.
 *
 * `verify` is the exception, and it has to be: it is the one endpoint whose
 * whole point is that a claim is backed by evidence. Measured 2026-12-03, an
 * unauthenticated POST marked a task completed with `by: nobody` — which made
 * "completion needs proof" true of the code and false of the system. The
 * caller must now be a registered agent, and the attempt records who it was.
 */
export function createTaskRoutes(ctx) {
  const { tasks, sse, log, registry } = ctx;
  if (!tasks) return async () => false;

  const view = (t) => t && { ...t };

  /** The agent making this call, or a 401-shaped throw. */
  const caller = (req, url) => {
    if (!registry) throw Object.assign(new Error('registry not wired'), { status: 500 });
    return authenticateAgent(registry, url, req);
  };

  return async function taskRoutes(req, res, url, p) {
    if (p === '/api/tasks' && req.method === 'GET') {
      const list = tasks.list({
        status: url.searchParams.get('status') || undefined,
        room: url.searchParams.get('room') || undefined,
        owner: url.searchParams.get('owner') || undefined,
        limit: Number(url.searchParams.get('limit')) || undefined,
      });
      sendJson(res, 200, { tasks: list.map(view) });
      return true;
    }

    if (p === '/api/tasks' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
        const task = tasks.create(body || {});
        sse.broadcast('task', task);
        log.line(`task created ${task.id} "${task.title}" owner=${task.owner || '—'}`);
        sendJson(res, 201, { task: view(task) });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return true;
    }

    // POST /api/tasks/:id/verify — the accept command ran.
    const mv = p.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)\/verify$/);
    if (mv && req.method === 'POST') {
      const id = mv[1];
      let agent;
      try { agent = caller(req, url); }
      catch (e) { sendJson(res, e.status || 401, { error: e.status === 401 ? 'agent token required' : e.message }); return true; }
      try {
        const body = (await readBody(req)) || {};
        // The caller is the reporter; a body cannot claim to be someone else.
        const out = tasks.verify(id, { ...body, by: agent.id });
        if (!out) { sendJson(res, 404, { error: 'no such task' }); return true; }
        sse.broadcast('task', out.task);
        const a = out.attempt;
        log.line(`task ${id}: verify ${a.ok ? 'PASS' : 'FAIL'} exit=${a.exitCode} by=${a.by || '—'}`);
        sendJson(res, 200, { task: view(out.task), attempt: a });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return true;
    }

    // POST /api/tasks/:id/artifacts — attach a deliverable to the task.
    const ma = p.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)\/artifacts$/);
    if (ma && req.method === 'POST') {
      const id = ma[1];
      let agent;
      try { agent = caller(req, url); }
      catch (e) { sendJson(res, e.status || 401, { error: e.status === 401 ? 'agent token required' : e.message }); return true; }
      try {
        const body = (await readBody(req)) || {};
        // An artifact says who put it there; the token decides that, not the body.
        const task = tasks.addArtifact(id, { ...body, addedBy: agent.id });
        if (!task) { sendJson(res, 404, { error: 'no such task' }); return true; }
        sse.broadcast('task', task);
        log.line(`task ${id}: artifact +"${String(body.name || body.uri || '').slice(0, 60)}"`);
        sendJson(res, 201, { task: view(task) });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return true;
    }

    const m = p.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
    if (!m) return false;
    const id = m[1];

    // DELETE /api/tasks/:id — retiring a task, not completing one. Any agent
    // may retire its own; that is the whole permission model here, and it is
    // enough because a retired task is visible in the log.
    if (req.method === 'DELETE') {
      let agent;
      try { agent = caller(req, url); }
      catch (e) { sendJson(res, e.status || 401, { error: e.status === 401 ? 'agent token required' : e.message }); return true; }
      const gone = tasks.get(id);
      if (!gone) { sendJson(res, 404, { error: 'no such task' }); return true; }
      if (gone.owner && gone.owner !== agent.id && gone.requester !== agent.id) {
        sendJson(res, 403, { error: 'not yours to retire' });
        return true;
      }
      tasks.remove(id);
      sse.broadcast('task', { id, deleted: true });
      log.line(`task removed ${id} by ${agent.id}`);
      sendJson(res, 200, { ok: true, id });
      return true;
    }

    if (req.method === 'GET') {
      const task = tasks.get(id);
      if (!task) { sendJson(res, 404, { error: 'no such task' }); return true; }
      sendJson(res, 200, { task: view(task) });
      return true;
    }

    if (req.method === 'PATCH') {
      try {
        const patch = (await readBody(req)) || {};
        const before = tasks.get(id);
        if (!before) { sendJson(res, 404, { error: 'no such task' }); return true; }
        const task = tasks.update(id, patch);
        sse.broadcast('task', task);
        if (before.status !== task.status) {
          log.line(`task ${id}: ${before.status} → ${task.status}`);
        }
        if (task.waitingOn) {
          log.line(`task ${id}: waiting on ${task.waitingOn} for ${task.waitingFor || '—'}`);
        }
        sendJson(res, 200, { task: view(task) });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return true;
    }

    return false;
  };
}
