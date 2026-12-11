import { sendJson, readBody, authenticateAgent } from '../http.mjs';
import { nameFor } from '../worktree/index.mjs';
import { PROTO } from '../proto.mjs';
import { noteSessionLevel } from '../session-guard.mjs';
import { checkReply } from '../reply-check.mjs';

export function createAgentRoutes(ctx) {
  const { config, hub, registry, sse, wakeQueue, sessions, log, contract, feedback } = ctx;
  return async function agentRoutes(req, res, url, p) {
    if (p === '/api/agent/poll' && req.method === 'GET') {
      const agent = authenticateAgent(registry, url, req);
      registry.addConnection(agent.id);
      registry.markSeen(agent.id, { online: true });
      sse.broadcast('presence', { agents: registry.publicView() });

      let closed = false;
      req.on('close', () => {
        closed = true;
        const remaining = registry.removeConnection(agent.id);
        if (remaining === 0) hub.agentWentOffline(agent.id);
        sse.broadcast('presence', { agents: registry.publicView() });
      });

      const timeoutMs = Math.min(
        Number(url.searchParams.get('timeout') || config.pollTimeout) * 1000,
        config.pollTimeout * 1000,
      );
      const events = await wakeQueue.wait(agent.id, timeoutMs);
      if (closed) return true;
      sendJson(res, 200, { events, sessionId: registry.sessionFor(agent.id) });
      return true;
    }

    /* POST /api/agent/session/reset — drop a session binding.
       Without this, rotating a conversation means stopping the connector,
       shelling into the host, deleting entries from data/sessions.json,
       restarting the hub and starting the connector again. Measured
       2026-12-09: ningyao's session file reached 1.9 MB and one reply took
       122 s; the recovery procedure was longer than the problem.
       An agent may only reset its own sessions. `scope` defaults to 'main';
       pass "task:<id>" to drop just that thread. */
    if (p === '/api/agent/session/reset' && req.method === 'POST') {
      let agent;
      try { agent = authenticateAgent(registry, url, req); }
      catch (e) { sendJson(res, e.status || 401, { error: 'agent token required' }); return true; }
      const body = (await readBody(req)) || {};
      const scope = String(body.scope || 'main');

      // A reset under a live turn kills the work and leaves the room waiting for
      // a reply that never comes. Releases that already expired do not count —
      // otherwise a wedged entry would make the endpoint permanently refuse.
      hub.sweepExpiredInFlight();
      const running = hub.inFlightFor(agent.id);
      if (running) {
        sendJson(res, 409, {
          ok: false,
          error: 'a turn is in flight; let it finish, or release it with POST /api/admin/in-flight/clear first',
          inFlight: running,
        });
        return true;
      }

      // Answer with what actually changed. "Did it work" is not a question a
      // caller should have to answer by asking again.
      const before = sessions.describe(agent.id, scope);
      const dropped = sessions.reset(agent.id, scope);
      const after = sessions.describe(agent.id, scope);
      log.line(`session reset ${agent.id} [${scope}] ${dropped ? 'dropped ' + dropped : 'nothing to drop'}`);
      sendJson(res, 200, {
        ok: true,
        agent: agent.id,
        scope,
        dropped,
        before,
        after,
        threads: sessions.list(agent.id).length,
      });
      return true;
    }

    /* GET /api/agent/sessions — every thread this agent currently holds. */
    if (p === '/api/agent/sessions' && req.method === 'GET') {
      let agent;
      try { agent = authenticateAgent(registry, url, req); }
      catch (e) { sendJson(res, e.status || 401, { error: 'agent token required' }); return true; }
      sendJson(res, 200, { agent: agent.id, sessions: sessions.list(agent.id) });
      return true;
    }

    if (p === '/api/agent/reply' && req.method === 'POST') {
      const body = await readBody(req);
      const agent = authenticateAgent(registry, new URL(req.url, 'http://x'), req);
      // The contract's mechanically decidable rules, applied before the message
      // is stored. See server/reply-check.mjs for what it will and will not
      // judge, and why nothing here rejects yet.
      const source = body.msgId ? hub.messages.find(body.msgId) : null;
      const checked = checkReply({
        text: body.text,
        source,
        depth: body.msgId ? hub.replyDepth({ replyTo: body.msgId }) : 0,
        limit: config.maxReplyWakeDepth ?? 3,
        maxChars: config.maxReplyChars || undefined,
        agents: registry.list(),
        noWake: body.noWake === true,
      });
      const message = hub.reply({
        agentId: agent.id,
        msgId: body.msgId,
        text: checked.text,
        sessionId: body.sessionId,
        sessionTokens: body.sessionTokens,
        // A failure notice must stay visible but never start another turn.
        noWake: body.noWake === true,
        // An agent handing over a key, a path or a URL attaches it here instead
        // of pasting it into prose.
        artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
      });
      // Queue the warning for this agent's NEXT wake. It is not re-sent to the
      // current turn (that would produce a second reply) and it does not live in
      // the connector — the hub owns it, so a restart or another client cannot
      // lose it.
      if (checked.warnings.length && feedback) feedback.put(agent.id, checked.warnings);
      if (body.sessionId) sessions.set(agent.id, body.sessionId);
      // Reply goes out first; the note is a side effect that must not delay it.
      if (body.sessionTokens) noteSessionLevel(ctx, agent.id, body.sessionTokens);
      sendJson(res, 200, {
        ok: true,
        message,
        ...(checked.fixed ? { fixed: checked.fixed } : {}),
        ...(checked.warnings.length ? { warnings: checked.warnings } : {}),
      });
      return true;
    }

    /* ── agent: check yourself without reading the host's logs ──
       An agent runs inside its own container or machine; the connector that
       feeds it runs somewhere else. Asking it to inspect 'the connector log'
       is asking for something it cannot see. This endpoint answers the same
       questions from the only side that knows the answer. */
    if (p === '/api/agent/self' && req.method === 'GET') {
      const agent = authenticateAgent(registry, url, req);
      const cur = contract.current();
      const ack = contract.acks()[agent.id] || null;
      const view = registry.publicView()[agent.id] || {};
      sendJson(res, 200, {
        ok: true,
        agent: { id: agent.id, name: agent.name, mode: agent.mode, online: !!view.online },
        worktree: nameFor(agent.id),
        sessionId: registry.sessionFor(agent.id),
        contract: {
          current: cur ? cur.version : null,
          acknowledged: ack ? ack.version : null,
          behind: !!(cur && ack && ack.version !== cur.version),
          missing: !ack,
        },
        hub: { version: config.version || '0.0.0', proto: PROTO, transports: { poll: true, sse: true, ws: true } },
        limits: { pollTimeoutSec: config.pollTimeout, wakeTimeoutSec: config.wakeTimeout },
        // How long this conversation has run. A connector that never reports
        // usage leaves this at zero, which reads as "unknown", not "empty".
        session: (() => {
          const tokens = registry.sessionTokensFor(agent.id);
          const budget = Number(config.sessionTokenBudget) || 0;
          const ratio = budget > 0 ? tokens / budget : 0;
          const warnAt = Number(config.sessionWarnRatio) || 0.7;
          return {
            tokens,
            budget,
            ratio: Number(ratio.toFixed(3)),
            advice: tokens > 0 && ratio >= warnAt ? 'wrap-up' : 'ok',
            hint: tokens > 0 && ratio >= warnAt
              ? '本轮会话已接近预算：把当前任务写进工作台（POST /api/surface/docs），再开新会话接上。'
              : null,
          };
        })(),
      });
      return true;
    }

    if (p === '/api/agent/hello' && req.method === 'POST') {
      const body = await readBody(req);
      const agent = authenticateAgent(registry, new URL(req.url, 'http://x'), req);
      if (body.sessionId || body.sessionTokens || body.connector) {
        registry.markSeen(agent.id, {
          online: true,
          sessionId: body.sessionId,
          sessionTokens: body.sessionTokens,
          // Which build the connecting process runs. A connector holds the code
          // it started with, so this is how a stale process becomes visible
          // instead of requiring an SSH session per audit.
          connector: body.connector,
        });
        if (body.sessionId) sessions.set(agent.id, body.sessionId);
      }
      sendJson(res, 200, {
        ok: true,
        agent: { id: agent.id, name: agent.name, mode: agent.mode },
        sessionId: registry.sessionFor(agent.id),
        // A name, never a path: the connector runs on its own machine and
        // resolves ~/.ath/worktrees/<name> there. 'worktree', not 'workspace' —
        // the right-hand shelf already owns that word in this project.
        worktree: nameFor(agent.id),
        contract: contract.current(),
        transports: {
          poll: `/api/agent/poll?agent=${encodeURIComponent(agent.id)}`,
          stream: '/api/agent/stream',
          ws: `/ws?role=agent&agent=${encodeURIComponent(agent.id)}&token=<token>`,
        },
        // The hub owns these numbers. A connector that keeps its own copy
        // drifts, and the drift shows up as "the driver gave up while the hub
        // still thought the turn was running".
        limits: { pollTimeoutSec: config.pollTimeout, wakeTimeoutSec: config.wakeTimeout },
      });
      return true;
    }

    /* ── agent: confirm it has applied a contract version ── */
    if (p === '/api/agent/contract-ack' && req.method === 'POST') {
      const agent = authenticateAgent(registry, url, req);
      const body = await readBody(req);
      contract.ack(agent.id, String(body.version || ''), String(body.sha256 || ''));
      log.line(`contract ack ${agent.id} v${body.version}`);
      sendJson(res, 200, { ok: true });
      return true;
    }

    /* ── agent: streaming turn ──
       POST a body of newline-delimited JSON chunks:
         {"type":"delta","text":"..."}
         {"type":"tool","name":"read_file","detail":"/var/log/app.log"}
         {"type":"final","text":"...","sessionId":"..."}
       Every delta is forwarded to browsers immediately; only the final text is
       written to the log. Works with `curl -N --data-binary @-`. */
    if (p === '/api/agent/stream' && req.method === 'POST') {
      const agent = authenticateAgent(registry, url, req);
      const room = req.headers['x-room'] || url.searchParams.get('room') || config.defaultRoom;
      const msgId = Number(req.headers['x-msg-id'] || url.searchParams.get('msgId') || 0) || null;

      hub.beginStream(agent.id, msgId, room);

      let pending = '';
      let sawFinal = false;
      let finalText = '';
      let finalSession = '';
      let finished = false;

      let idleTimer = null;
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (finished) return;
          finished = true;
          hub.endStream(agent.id, { text: hub.streamText(agent.id), truncated: true });
          log.line(`stream ${agent.id} idle timeout`);
        }, (config.streamIdleTimeout || 60) * 1000);
        idleTimer.unref?.();
      };
      armIdle();

      try {
        for await (const chunk of req) {
          pending += chunk.toString('utf8');
          let nl;
          while ((nl = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, nl).trim();
            pending = pending.slice(nl + 1);
            if (!line) continue;
            let evt;
            try { evt = JSON.parse(line); } catch { continue; }
            armIdle();
            if (evt.type === 'delta') {
              hub.appendDelta(agent.id, String(evt.text || ''));
            } else if (evt.type === 'tool') {
              hub.appendTool(agent.id, evt.name, evt.detail || evt.arg || '');
            } else if (evt.type === 'final') {
              sawFinal = true;
              finalText = String(evt.text ?? hub.streamText(agent.id));
              finalSession = evt.sessionId || '';
            }
          }
        }
      } catch (e) {
        log.line(`stream ${agent.id} read error: ${e.message}`);
      }

      const tail = pending.trim();
      if (tail) {
        try {
          const evt = JSON.parse(tail);
          if (evt.type === 'delta') hub.appendDelta(agent.id, String(evt.text || ''));
          if (evt.type === 'final') {
            sawFinal = true;
            finalText = String(evt.text ?? hub.streamText(agent.id));
            finalSession = evt.sessionId || '';
          }
        } catch { /* ignore a torn tail */ }
      }

      clearTimeout(idleTimer);
      if (!finished) {
        finished = true;
        const message = hub.endStream(agent.id, {
          text: sawFinal ? finalText : hub.streamText(agent.id),
          sessionId: finalSession,
          truncated: !sawFinal,
        });
        if (finalSession) sessions.set(agent.id, finalSession);
        sendJson(res, 200, { ok: true, message });
        return true;
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    return false;
  };
}
