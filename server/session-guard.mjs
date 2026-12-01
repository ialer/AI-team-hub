/**
 * Session guard — when a conversation gets long, say so where someone will see it.
 *
 * /api/agent/self already answers "how long is this conversation", but an agent
 * only sees that if it asks. The failure this prevents: a session crosses the
 * budget, nobody notices, and the agent keeps going on a conversation whose
 * summary is doing more work than the history.
 *
 * The note goes on the shelf rather than into the room: a message scrolls away,
 * a task with an id stays until someone clears it.
 */
/** One note per agent per hub process. A restart re-checks, which is correct —
 *  after a restart the conversation is still as long as it was. */
const warned = new Set();

/**
 * @returns {{tokens:number,budget:number,ratio:number,warned:boolean}|null}
 */
export function noteSessionLevel(ctx, agentId, tokens) {
  const budget = Number(ctx.config.sessionTokenBudget) || 0;
  const warnAt = Number(ctx.config.sessionWarnRatio) || 0.7;
  const used = Number(tokens) || 0;
  if (!budget || used <= 0) return null;

  const ratio = used / budget;
  if (ratio < warnAt) return null;

  if (warned.has(agentId)) return { tokens: used, budget, ratio, warned: true };

  warned.add(agentId);
  const pct = Math.round(ratio * 100);
  try {
    ctx.surfaces.write('tasks', {
      upsert: {
        id: 'wrapup-' + agentId,
        title: `${agentId} 的会话已用到 ${pct}%，该收口了`,
        status: 'todo',
        owner: agentId,
      },
      author: { id: 'hub', name: 'Hub' },
    });
    ctx.log.line(`session note for ${agentId}: ${used}/${budget} (${pct}%)`);
  } catch (e) {
    // A note that fails to land must not fail the reply that triggered it.
    ctx.log.line(`session note for ${agentId} failed: ${e.message}`);
  }
  return { tokens: used, budget, ratio, warned: true };
}

/** Test seam: forget which agents have been warned. */
export function _resetWarned() {
  warned.clear();
}
