import { sendJson, readBody } from '../http.mjs';

/**
 * Tasks: create, inspect, and move state.
 *
 * Reads are open like the rest of the human API. Writes record who moved the
 * task so the log explains a state change without replaying the conversation.
 */
export function createTaskRoutes(ctx) {
  const { tasks, sse, log } = ctx;
  if (!tasks) return async () => false;

  const view = (t) => t && { ...t };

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
      try {
        const body = (await readBody(req)) || {};
        const out = tasks.verify(id, body);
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
      try {
        const body = (await readBody(req)) || {};
        const task = tasks.addArtifact(id, body);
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
