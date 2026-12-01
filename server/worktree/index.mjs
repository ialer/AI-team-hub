/**
 * Worktree registry.
 *
 * The hub decides *whether* an agent gets an isolated directory and what it is
 * called. It does not decide where that directory lives: a connector usually
 * runs on another machine, and sometimes in another container. A path the hub
 * can see is a path that connector cannot — /app/worktree/ningxi here is a
 * directory that does not exist on the host running the agent.
 *
 * So: the hub hands out a name, and each connector resolves that name locally
 * (~/.ath/worktrees/<name>). Nothing about a worktree crosses a machine
 * boundary except its name.
 *
 * Earlier versions had the hub create and hand out absolute paths. That broke
 * every remote agent at once: spawn reported "docker ENOENT" because the cwd
 * it was given did not exist, and the message pointed at the wrong thing.
 */

/** The worktree name the hub publishes for an agent. */
export function nameFor(agentId) {
  return String(agentId);
}

/**
 * Every agent that has a worktree, derived from config rather than from the
 * filesystem: the hub keeps no agent directories of its own.
 * @param {{agents?: Array<{id: string}>}} config
 */
export function list(config) {
  return (config.agents || []).map((a) => nameFor(a.id)).sort();
}

/** Does this agent get a worktree? */
export function has(config, agentId) {
  return (config.agents || []).some((a) => a.id === agentId);
}
