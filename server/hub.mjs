/**
 * Hub core: message flow, wake routing, presence.
 *
 * This module owns the two things that make the project work:
 *   1. a message is appended once and fanned out to every listener;
 *   2. only the agents actually @-mentioned are woken, each in its own turn.
 *
 * It knows nothing about how an agent runs — that belongs to adapters (push) or
 * to the agent itself (connector / long poll).
 */
import { createMentionResolver, stripMentions } from './mentions.mjs';
import { parseSegments, isMultiAddress } from './addressing.mjs';
import { getAdapter } from './adapters/index.mjs';
import { EventEmitter } from 'node:events';

/**
 * Deliverables attached to a message.
 *
 * Kept deliberately flat: a name to show, a kind to render, and one locator.
 * Anything richer (mime, size, checksum) belongs to the file store, not to the
 * chat record — the message only has to say "here is the thing, here is where
 * it lives".
 */
const ARTIFACT_KINDS = new Set(['file', 'key', 'link', 'note', 'credential']);

export function normalizeArtifacts(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 10)
    .map((a) => {
      if (!a || typeof a !== 'object') return null;
      const name = String(a.name || '').trim().slice(0, 120);
      const uri = String(a.uri || '').trim().slice(0, 500);
      if (!name && !uri) return null;
      const kind = ARTIFACT_KINDS.has(a.kind) ? a.kind : 'file';
      const note = a.note ? String(a.note).slice(0, 200) : undefined;
      return { name: name || uri, kind, ...(uri ? { uri } : {}), ...(note ? { note } : {}) };
    })
    .filter(Boolean);
}

export class Hub {
  constructor({ config, log, messages, registry, sse, wakeQueue, dialogs, contract = null, tasks = null, sessions = null, feedback = null }) {
    this.config = config;
    this.log = log;
    this.messages = messages;
    this.registry = registry;
    this.sse = sse;
    this.wakeQueue = wakeQueue;
    this.dialogs = dialogs;
    this.contract = contract;
    // Optional: a hub without a task store still works, it just cannot settle
    // waits. Tests build one; the server always passes one.
    this.tasks = tasks;
    this.feedback = feedback;
    // Optional too. Without it every wake resolves to the agent's one session,
    // which is exactly the pre-2026-12-09 behaviour — useful for tests that do
    // not care, and harmless in production because the server always passes it.
    this.sessions = sessions;

    this.resolveMentions = createMentionResolver(config.agents);
    this.inFlight = new Map(); // agentId -> { msgId, startedAt, timer }
    // Wakes that arrived while the agent was mid-turn. Dropping them silently
    // loses task messages, so they wait here and are delivered one by one.
    this.pending = new Map(); // agentId -> payload[]
    this.streams = new Map();  // agentId -> live stream buffer

    // Safety net: a wake that never got its reply and whose timer somehow did
    // not fire would otherwise keep the agent "busy" forever and silently
    // swallow every later mention. Sweeping is idempotent - expireInFlight is
    // a no-op when the entry is already gone.
    this.sweepTimer = setInterval(() => this.sweepExpiredInFlight(), 30_000);
    this.sweepTimer.unref?.();

    // Anything that needs to react to a finished turn (e.g. a running
    // discussion) subscribes here instead of polling the message log.
    this.events = new EventEmitter();
    this.events.setMaxListeners(50);
  }

  /* ── reads ────────────────────────────────────────────── */

  state() {
    return {
      human: this.config.human,
      agents: this.registry.publicView(),
      rooms: this.messages.rooms(),
      defaultRoom: this.config.defaultRoom,
      adapters: [...new Set(this.config.agents.filter((a) => a.adapter).map((a) => a.adapter))],
      busy: [...this.inFlight.keys()],
      lastId: this.messages.nextId - 1,
    };
  }

  /* ── writes ───────────────────────────────────────────── */

  /**
   * Append a message, broadcast it, and wake whoever was mentioned.
   * @returns the stored message
   */
  say({ room, from, text, refs = [], images = [], artifacts = [], kind = 'chat', dialog = null, origin = 'user', taskId = null, threadId = null, replyTo = null }) {
    const body = String(text || '').trim();
    if (!body && !dialog) throw new Error('empty message');

    // Mentions are resolved for every kind, not just plain chat: a discussion
    // turn wakes its speaker by mentioning them, and it is not a 'chat' message.
    const mentions = this.resolveMentions(body);
    const message = this.messages.append({
      room: room || this.config.defaultRoom,
      from,
      text: body,
      mentions,
      refs,
      ...(images && images.length ? { images: images.slice(0, 8) } : {}),
      // Deliverables — a key, a path, a URL — belong on the message that hands
      // them over. Pasting them into prose and copying them to a file store is
      // how the T4 key ended up in three places and none of them authoritative.
      ...(artifacts && artifacts.length ? { artifacts: normalizeArtifacts(artifacts) } : {}),
      kind,
      origin,
      ...(dialog ? { dialog } : {}),
      // Optional task grouping. Absent fields keep the message exactly as
      // before, so existing clients see no change.
      ...(taskId ? { taskId: String(taskId).slice(0, 64) } : {}),
      ...(threadId ? { threadId: String(threadId).slice(0, 64) } : {}),
      // The reply target was accepted and then dropped, so a message sent with
      // the reply button carried no quote and, worse, woke nobody: the person
      // had addressed an agent by clicking it and the hub saw only text.
      ...(replyTo ? { replyTo: Number(replyTo) || null } : {}),
    });

    this.sse.broadcast('message', message);

    // Persist a dialog so it survives a reload and can be answered later.
    if (dialog && dialog.id) {
      this.dialogs.set(dialog.id, {
        ...dialog,
        room: message.room,
        messageId: message.id,
        agentId: from,
        status: 'open',
        createdAt: message.ts,
      });
    }

    this.log.line(`say ${from} → [${mentions.join(',') || '—'}] ${stripMentions(body).slice(0, 60)}`);
    // Manual discussions wait for an operator mention; emit before waking so a
    // waiter can claim the turn.
    this.events.emit('said', message);
    this.wake(message);
    return message;
  }

  /** An agent posts a reply (connector path). */
  reply({ agentId, msgId, text, sessionId, sessionTokens, artifacts = [], sessionScope = null, noWake = false }) {
    if (!this.registry.get(agentId)) throw new Error(`unknown agent ${agentId}`);
    const source = this.messages.find(msgId);
    // The connector echoes back the scope it was woken for. Falling back to
    // "derive it from the source message" looked equivalent and was not:
    // measured 2026-12-09, a reply whose msgId did not resolve wrote the task's
    // session id into 'main', so the task thread then resumed the operator's
    // conversation and the next wake blocked on a session already in use.
    const scope = sessionScope || this.scopeFor(source);
    // A reply with no resolvable source and no declared scope has nowhere to
    // store a session id; storing it under 'main' would be a guess.
    const canStore = !!sessionScope || !!source;

    // Store the id against the scope that produced it. 'main' also updates
    // presence, because that is what /api/agent/self and hello report.
    if (this.sessions && sessionId && canStore) {
      this.sessions.set(agentId, scope, sessionId, { tokens: sessionTokens });
    }
    if (scope === 'main' && (sessionId || sessionTokens)) {
      this.registry.markSeen(agentId, { online: true, sessionId, sessionTokens });
    }

    this.clearInFlight(agentId, 'replied');
    const room = source ? source.room : this.notificationRoom(agentId);

    const message = this.messages.append({
      room,
      from: agentId,
      text: String(text || ''),
      mentions: this.resolveMentions(text),
      replyTo: msgId || null,
      // A reply belongs to whatever task the message it answers belonged to.
      // Without this the thread splits in two the moment anyone answers.
      ...(source && source.taskId ? { taskId: source.taskId } : {}),
      ...(artifacts && artifacts.length ? { artifacts: normalizeArtifacts(artifacts) } : {}),
      kind: 'chat',
      origin: 'agent',
      // A failure notice: stored and shown, but it must not wake anyone.
      ...(noWake ? { noWake: true } : {}),
    });
    this.sse.broadcast('message', message);
    this.log.line(`reply ${agentId} (${String(text || '').length} chars)${noWake ? ' [noWake]' : ''}`);
    // Let whoever is waiting (a discussion turn) know this agent has spoken.
    this.events.emit('turn', { agentId, message, room });

    // A reply can itself mention someone — let it start the next turn.
    const woken = this.wake(message);

    // A reply can also end a wait. If this agent is exactly who the task was
    // blocked on, the party waiting for it should hear that without anyone
    // typing an @ — that manual chase is what the task record exists to remove.
    if (message.taskId) this.settleTaskWait(message, woken);

    return message;
  }

  /**
   * Wake whoever was blocked on this task, now that the blocker has spoken.
   *
   * The payload carries why it was delivered: an agent woken by a task wait
   * needs to know that, otherwise it looks like an unprompted message from a
   * colleague and gets answered as one.
   */
  settleTaskWait(message, alreadyWoken = null) {
    if (!this.tasks) return;
    // A report, not a settlement: the party we were waiting on spoke, and that
    // is worth waking the waiter for, but it does not finish the task. Measured
    // 2026-12-03: clearing the wait on speech left a task "doing" while yy had
    // no working SSH at all.
    const settled = this.tasks.progressFrom(message.taskId, message.from);
    if (!settled) return;
    // The message already reached this agent through a mention or a reply.
    // Waking it again for the same message would deliver the turn twice.
    if (alreadyWoken && alreadyWoken.has(settled.waiter)) {
      this.log.line(`task ${settled.task.id}: ${settled.waiter} already woken by this message`);
      return;
    }
    const agent = this.registry.get(settled.waiter);
    if (!agent || !agent.enabled) return;

    const payload = this.buildWakePayload(agent, message);
    payload.task = settled.task;
    payload.taskProgress = {
      taskId: settled.task.id,
      title: settled.task.title,
      waitingFor: settled.waitingFor,
      by: message.from,
      // Say it plainly: this is a reply, not proof. The waiter is being told
      // to run the accept command, not to assume the thing works.
      settled: false,
      accept: settled.task.accept || null,
    };
    if (this.inFlight.has(agent.id)) {
      const limit = this.config.pendingWakeLimit || 5;
      const q = this.pending.get(agent.id) || [];
      if (q.length < limit) {
        q.push(payload);
        this.pending.set(agent.id, q);
        this.log.line(`queued ${agent.id}: task wait settled while busy`);
      }
    } else {
      this.deliverWake(agent.id, payload, message.id);
    }
    this.log.line(`task ${settled.task.id}: ${message.from} answered, woke ${settled.waiter}`);
  }

  /** Last room an agent spoke in; falls back to the default room. */
  notificationRoom(agentId) {
    const recent = this.messages.items.filter((m) => m.from === agentId).pop();
    return recent ? recent.room : this.config.defaultRoom;
  }

  /* ── wake routing ─────────────────────────────────────── */

  wake(message) {
    // A failure notice is visible but never a turn. Measured 2026-12-09:
    // error replies re-woke their source author 45 times at 25 s intervals.
    if (message && message.noWake) return new Set();
    // Addressing is not content: "@ningwei 。" delivers nothing, and waking a
    // colleague to receive nothing is how a two-agent loop starts.
    if (this.isEmptyReply(message)) {
      this.log.line(`no wake for msg ${message.id}: nothing but addresses and punctuation`);
      return new Set();
    }
    // Two agents answering each other with nothing new is not a conversation.
    // Measured 2026-12-03: six consecutive "待命" round-trips inside one task,
    // zero progress, every turn paid for. A human turn resets the count.
    if (this.isEcho(message)) return new Set();

    const targets = new Set(
      (message.mentions || []).filter((id) => id !== message.from && id !== 'human'),
    );

    // Replying to a message addresses its author, whether or not the text
    // repeats their name. Without this an agent could answer a colleague
    // through the reply button and be ignored — the reply was stored, quoted
    // in the UI, and never delivered.
    const parent = message.replyTo ? this.messages.find(message.replyTo) : null;
    const author = parent && parent.from;
    if (author && author !== message.from && author !== 'human') {
      // Two agents answering each other forever would never settle. Bound how
      // far the implicit wake reaches; past that, a reply is a note, not a turn.
      const depth = this.replyDepth(message);
      const limit = this.config.maxReplyWakeDepth ?? 3;
      if (depth <= limit) targets.add(author);
      else this.log.line(`no implicit wake for ${author}: reply chain ${depth} deep (limit ${limit})`);
    }

    for (const agentId of targets) {
      const agent = this.registry.get(agentId);
      if (!agent || !agent.enabled) continue;
      if (this.inFlight.has(agentId)) {
        this.queueWhileBusy(agent, message);
        continue;
      }
      if (agent.mode === 'push') this.wakeViaAdapter(agent, message);
      else this.wakeViaQueue(agent, message);
    }
    // Callers need to know who this message already reached: a task wait must
    // not wake the same agent a second time for the same message.
    return targets;
  }

  /**
   * How many reply hops back to the root of this thread.
   *
   * Bounded and cycle-safe: a corrupt or self-referencing chain stops instead
   * of spinning, and the counter is only used to decide whether an implicit
   * wake is still a conversation or already a loop.
   */
  replyDepth(message) {
    let depth = 0;
    let cur = message;
    const seen = new Set();
    while (cur && cur.replyTo && depth < 50) {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      cur = this.messages.find(cur.replyTo);
      if (!cur) break;
      // A human turn ends the agent-to-agent stretch. The people in the room
      // are steering, so the next reply is a conversation, not a loop — a
      // plain chain length would spend the budget on a long thread and stop
      // waking anyone halfway through it.
      if (cur.from === 'human') break;
      depth++;
    }
    return depth;
  }

  /**
   * Has this thread turned into agents answering themselves?
   *
   * Counts the agent turns between this message and the last human message,
   * walking the reply chain. The limit is deliberately blunt: a healthy
   * exchange between two agents either produces an artifact or gets a person's
   * attention before it gets this far.
   *
   * The first version began with `if (!message.taskId) return false`, so a
   * thread without a task was never counted at all. Measured 2026-12-11: three
   * agents exchanged 78 messages that were nothing but "@someone", because
   * their thread carried no task id. The chain is the thread; a task id is only
   * an optional label on it.
   */
  isEcho(message) {
    if (message.from === 'human') return false;
    const limit = this.config.maxAgentTurnsWithoutHuman ?? 6;
    if (!limit) return false;

    const turns = this.agentTurnsSinceHuman(message);
    if (turns < limit) return false;
    this.log.line(
      `suppressed echo: ${turns} agent turns without a human (task ${message.taskId || '-'}, msg ${message.id})`,
    );
    this.events.emit('echo', { taskId: message.taskId || null, turns, limit, message });
    return true;
  }

  /**
   * Agent turns between this message and the last human one, inclusive.
   *
   * Two ways to count, and the larger wins, because a thread can be recorded
   * two ways and neither is present in every case:
   *
   *   chain  — walk replyTo back to the last human message. This is what a real
   *            connector reply produces (hub.reply always sets replyTo).
   *   task   — count agent messages after the last human message with the same
   *            taskId. Covers messages that carry a task but no replyTo.
   *
   * A thread with neither used to count as zero, so three agents exchanged 78
   * messages reading "@someone" (measured 2026-12-11). Counting the message
   * itself as one turn means a lone agent reply never looks like a loop.
   */
  agentTurnsSinceHuman(message) {
    // chain
    let chain = 0;
    let cur = message;
    const seen = new Set();
    while (cur && chain < 200) {
      if (cur.from === 'human') break;
      chain++;
      if (cur.id != null) {
        if (seen.has(cur.id)) break;
        seen.add(cur.id);
      }
      cur = cur.replyTo ? this.messages.find(cur.replyTo) : null;
    }

    // task
    let task = 0;
    if (message.taskId) {
      const inTask = this.messages.all().filter((m) => m.taskId === message.taskId);
      for (let i = inTask.length - 1; i >= 0; i--) {
        if (inTask[i].from === 'human') break;
        task++;
      }
    }

    return Math.max(chain, task);
  }

  /**
   * A reply that says nothing but still carries an address.
   *
   * Measured 2026-12-11: messages of the form "@ningwei 。" — the agent was
   * woken with nothing new to say and answered with the address alone, which
   * woke the other side, which answered the same way. Addressing is not
   * content; without content there is nothing to deliver.
   */
  isEmptyReply(message) {
    if (!message || message.from === 'human') return false;
    const stripped = String(message.text || '')
      .replace(/@[\p{L}\p{N}_-]+/gu, '')
      .replace(/[\s\p{P}\p{S}]/gu, '');
    return stripped.length < 2;
  }

  /** Connector path: hand the payload to a live WebSocket, else queue it. */
  wakeViaQueue(agent, message) {
    this.deliverWake(agent.id, this.buildWakePayload(agent, message), message.id);
  }

  /**
   * Deliver one wake: live socket first, poll queue as the HTTP fallback.
   * Shared by the direct path and the busy-queue drain so both behave the same.
   */
  deliverWake(agentId, payload, msgId) {
    const delivered = typeof this.wsSender === 'function' && this.wsSender(agentId, payload);
    if (!delivered) this.wakeQueue.push(agentId, payload);
    this.markInFlight(agentId, msgId, delivered ? 'pushed-ws' : 'queued');
    this.sse.broadcast('typing', { who: agentId, on: true });
  }

  /** Keep a wake instead of dropping it when the agent is still working. */
  queueWhileBusy(agent, message) {
    const limit = this.config.pendingWakeLimit || 5;
    const q = this.pending.get(agent.id) || [];
    if (q.length >= limit) {
      this.log.line(`drop ${agent.id}: ${limit} wakes already waiting`);
      return;
    }
    q.push(this.buildWakePayload(agent, message));
    this.pending.set(agent.id, q);
    this.log.line(`queued ${agent.id}: busy, ${q.length} waiting`);
  }

  /** After a turn ends, start the next queued wake (if any). */
  drainPending(agentId) {
    const q = this.pending.get(agentId);
    if (!q || !q.length) return;
    const next = q.shift();
    if (!q.length) this.pending.delete(agentId);
    this.log.line(`dequeued ${agentId}: ${q.length} still waiting`);
    this.deliverWake(agentId, next, next.msgId);
  }

  /** Register the WebSocket delivery hook. Returns true when the agent is connected. */
  setWsSender(fn) {
    this.wsSender = fn;
  }

  /**
   * Rebuild the @ mention resolver.
   *
   * Must be called whenever the agent roster changes at runtime — otherwise a
   * freshly joined agent is invisible to @ parsing and never wakes.
   */
  refreshAgents() {
    this.resolveMentions = createMentionResolver(this.registry.list());
    this.sse.broadcast('presence', { agents: this.registry.publicView() });
    this.sse.broadcast('roster', this.state());
  }

  /** Push path: call the adapter and post its reply back as a normal message. */
  async wakeViaAdapter(agent, message) {
    const adapter = getAdapter(agent.adapter);
    if (!adapter) {
      this.log.line(`skip ${agent.id}: unknown adapter ${agent.adapter}`);
      return;
    }

    this.markInFlight(agent.id, message.id, 'pushing');
    this.sse.broadcast('typing', { who: agent.id, on: true });

    try {
      const sessionId = this.registry.sessionFor(agent.id);
      const c = this.contract && this.contract.current();
      const contractPrefix = c ? `【团队契约 v${c.version}】\n${c.text}\n\n` : '';
      const result = await adapter.wake({
        text: contractPrefix + message.text,
        sessionId,
        // Same field the connector path carries. A driver that only speaks text
        // ignores it; one that can take image parts uses it.
        images: message.images || [],
        config: agent.adapterConfig || {},
      });
      if (result.sessionId) this.registry.markSeen(agent.id, { online: true, sessionId: result.sessionId });
      this.registry.markReachable(agent.id, true);

      const reply = this.messages.append({
        room: message.room,
        from: agent.id,
        text: result.text || '',
        mentions: this.resolveMentions(result.text),
        replyTo: message.id,
        kind: 'chat',
        origin: 'agent',
      });
      this.sse.broadcast('message', reply);
      this.log.line(`reply ${agent.id} (${(result.text || '').length} chars)`);
      // Same signal the connector path emits, so a discussion waiting on this
      // agent is released regardless of how the agent was woken.
      this.events.emit('turn', { agentId: agent.id, message: reply, room: message.room });
      this.wake(reply);
    } catch (e) {
      // Remember the failure so the UI can show this push agent as unreachable
      // instead of pretending nothing happened.
      this.registry.markReachable(agent.id, false);
      this.sse.broadcast('presence', { agents: this.registry.publicView() });
      this.systemNotice(message.room, `${this.displayName(agent.id)} 唤醒失败：${String(e.message).slice(0, 300)}`);
    } finally {
      this.clearInFlight(agent.id, 'done');
      this.sse.broadcast('typing', { who: agent.id, on: false });
    }
  }

  /**
   * Context an agent receives alongside the mention.
   *
   * When one message addresses several agents, `text` carries only this
   * agent's slice so it does not have to work out which half was meant for it.
   * `fullText` keeps the original for anyone who wants the wider picture, and
   * a single-mention message is delivered exactly as before.
   */
  /**
   * Which conversation this turn belongs to.
   *
   * 'main' is the operator's thread with this agent. A task gets its own, so a
   * task wake and an operator message never fight over one dsh session — that
   * fight is what made ningwei look unresponsive on 2026-12-09.
   */
  scopeFor(message) {
    return message && message.taskId ? `task:${message.taskId}` : 'main';
  }

  /** The session id this agent should resume for this scope, or null to start one. */
  sessionForScope(agent, scope) {
    if (this.sessions) {
      const sid = this.sessions.get(agent.id, scope);
      if (sid) return sid;
    }
    // 'main' falls back to presence, which is what connectors report on hello.
    if (scope === 'main') return this.registry.sessionFor(agent.id);
    return null;
  }

  buildWakePayload(agent, message) {
    const context = this.contextFor(message);
    // Take, do not peek: a warning delivered every turn becomes noise, and the
    // agent has already seen it once. The queue lives here, not in any one
    // connector, so a restart or a different client cannot lose it.
    const feedback = this.feedback ? this.feedback.take(agent.id) : [];
    const mentions = message.mentions || [];
    const segments = isMultiAddress(mentions)
      ? parseSegments(message.text, mentions, this.registry.list())
      : [];
    const mine = segments.find((s) => s.agentId === agent.id);
    return {
      msgId: message.id,
      room: message.room,
      from: message.from,
      text: mine ? mine.text : message.text,
      ts: message.ts,
      mentions,
      addressedTo: mine ? agent.id : undefined,
      fullText: mine ? message.text : undefined,
      replyTo: message.replyTo || undefined,
      refs: message.refs || [],
      // The images on the message being answered. Without these an agent that is
      // asked "what is wrong in this screenshot" receives a question and no
      // screenshot — the one case where text alone cannot carry the request.
      images: message.images || [],
      artifacts: message.artifacts || [],
      // Which task this turn belongs to. The field was stored on messages and
      // queryable by taskId, but never reached the agent, so every wake looked
      // like an isolated remark.
      taskId: message.taskId || undefined,
      // A standing role the agent must hold across turns, declared in config.
      //
      // Never derived from chat history: an agent with no session of its own
      // only sees the last few messages, so a persona written into the
      // transcript disappears the moment the window scrolls past it. Measured
      // 2026-12-09: a five-rule role held for five turns straight, and the sixth
      // would have lost it had eight unrelated messages arrived in between.
      //
      // Absent, not empty: an empty string would read as "you have no role",
      // which is a different instruction from "nothing declared".
      ...(agent.persona ? { persona: agent.persona } : {}),
      ...(feedback.length ? { feedback } : {}),
      // Tells the agent where it is. Measured: yy announced "ATH unreachable"
      // inside ATH because it probed for a local client instead of reading the
      // channel it was speaking on.
      channel: 'ath',
      // Scoped: a task thread must not resume the operator's conversation.
      sessionScope: this.scopeFor(message),
      sessionId: this.sessionForScope(agent, this.scopeFor(message)),
      context: context.map((m) => ({
        id: m.id,
        from: m.from,
        taskId: m.taskId || undefined,
        text: m.text,
        ts: m.ts,
        // Older turns keep only a count: the URLs would bloat every wake, and an
        // agent that needs one can still read it back from /api/messages.
        ...(m.images && m.images.length ? { imageCount: m.images.length } : {}),
      })),
    };
  }

  /**
   * What the agent sees around the message it was woken for.
   *
   * A task thread is its own context. When a message belongs to a task, the
   * agent gets that task's messages instead of whatever was said in the room
   * last — a room window let one agent's long narrative become another agent's
   * apparent task list. Measured on 2026-12-02: ningyao answered by repeating
   * yy's plan to "ask ningyao", because yy's paragraph filled the window.
   */
  contextFor(message) {
    if (message.taskId) {
      const inTask = this.messages
        .all()
        .filter((m) => m.taskId === message.taskId && m.id !== message.id);
      if (inTask.length) return inTask.slice(-this.config.contextWindow);
    }
    // The message being answered is already in `text`; repeating it in the
    // context made agents quote themselves back.
    return this.messages
      .tail(message.room, this.config.contextWindow)
      .filter((m) => m.id !== message.id);
  }
  /* ── in-flight bookkeeping ────────────────────────────── */

  markInFlight(agentId, msgId, phase) {
    const entry = {
      msgId,
      startedAt: Date.now(),
      phase,
      deadline: Date.now() + this.config.wakeTimeout * 1000,
    };
    entry.timer = setTimeout(() => this.expireInFlight(agentId, 'timeout'), this.config.wakeTimeout * 1000);
    // unref'd so the timer never keeps the process alive: the hub has to be
    // able to exit promptly (tests, "ath up" restart). That also means the
    // timer alone cannot be trusted to release the slot — the deadline sweep
    // below is the real safety net, and it covers every path that reaches
    // markInFlight.
    entry.timer.unref?.();
    this.inFlight.set(agentId, entry);
  }

  /** Release every in-flight entry whose deadline has passed. */
  sweepExpiredInFlight() {
    const now = Date.now();
    for (const [agentId, entry] of this.inFlight) {
      if (entry.deadline && now >= entry.deadline) this.expireInFlight(agentId, 'sweep');
    }
  }

  /**
   * The turn this agent is running right now, if any.
   *
   * Used by the session-reset endpoint. Dropping a binding under a live turn
   * kills the work in progress and leaves the room waiting for a reply that
   * will never arrive, so the caller needs to know before it deletes anything.
   * The hub only answers what it knows; the decision is the caller's.
   */
  inFlightFor(agentId) {
    const entry = this.inFlight.get(agentId);
    if (!entry) return null;
    return {
      msgId: entry.msgId,
      phase: entry.phase,
      startedAt: entry.startedAt,
      deadline: entry.deadline,
    };
  }

  /**
   * Release one in-flight entry and say so once. Split out of markInFlight so
   * the periodic sweep can call the same path with a different reason.
   */
  expireInFlight(agentId, reason) {
    const entry = this.inFlight.get(agentId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.inFlight.delete(agentId);
    this.wakeQueue.clear(agentId);
    this.sse.broadcast('typing', { who: agentId, on: false });
    this.log.line(`in-flight ${agentId} released (${reason})`);
    // Timeout is not a reason to lose the next task message: try it.
    this.drainPending(agentId);
    if (reason === 'timeout') {
      this.systemNotice(
        this.notificationRoom(agentId),
        `${this.displayName(agentId)} 超时未响应（${this.config.wakeTimeout}s）`,
      );
    }
    return true;
  }

  clearInFlight(agentId, reason) {
    if (!this.inFlight.get(agentId)) return;
    this.expireInFlight(agentId, reason);
    // A turn just finished: hand the next waiting wake over instead of leaving
    // it stranded until someone mentions the agent again.
    this.drainPending(agentId);
  }

  /**
   * The agent's last poller went away.
   *
   * If it was mid-turn the wake is still in the queue, so drop the in-flight
   * marker (but keep the queued wake) — otherwise the agent stays "busy" until
   * the timeout and every new mention is silently skipped.
   */
  agentWentOffline(agentId) {
    const entry = this.inFlight.get(agentId);
    if (entry && (entry.phase === 'queued' || entry.phase === 'pushed-ws')) {
      clearTimeout(entry.timer);
      this.inFlight.delete(agentId);
      this.sse.broadcast('typing', { who: agentId, on: false });
      this.log.line(`${agentId} went offline mid-turn; turns kept for reconnect`);
    }
  }

  /* ── streaming ────────────────────────────────────────── */

  /**
   * A streaming turn started. The partial text lives in memory and is pushed to
   * browsers on every delta; nothing is written to the log until it ends, so a
   * dropped stream never leaves a half sentence in history.
   */
  beginStream(agentId, msgId, room) {
    if (!this.registry.get(agentId)) throw new Error(`unknown agent ${agentId}`);
    this.clearInFlight(agentId, 'stream');
    this.markInFlight(agentId, msgId, 'streaming');

    const stream = {
      agentId,
      msgId,
      room: room || this.notificationRoom(agentId),
      text: '',
      startedAt: Date.now(),
      tools: [],
    };
    this.streams.set(agentId, stream);
    this.sse.broadcast('typing', { who: agentId, on: true });
    this.sse.broadcast('stream_start', {
      from: agentId, msgId, room: stream.room,
      name: this.displayName(agentId),
    });
    return stream;
  }

  /** Push one incremental chunk to every browser watching. */
  appendDelta(agentId, text) {
    const stream = this.streams.get(agentId);
    if (!stream) return null;
    stream.text += text;
    this.sse.broadcast('delta', { from: agentId, msgId: stream.msgId, text });
    return stream;
  }

  /** Record a tool call so the UI can show what the agent is doing. */
  appendTool(agentId, name, detail) {
    const stream = this.streams.get(agentId);
    if (!stream) return null;
    stream.tools.push({ name, detail });
    this.sse.broadcast('tool', {
      from: agentId, msgId: stream.msgId, name: String(name || ''), detail: String(detail || ''),
    });
    return stream;
  }

  /**
   * Finish a streaming turn: persist one message with the full text.
   * If the agent never sent a final block, whatever arrived is used and the
   * message is flagged `truncated` so the reader knows it was cut short.
   */
  endStream(agentId, { text, sessionId, truncated = false } = {}) {
    const stream = this.streams.get(agentId);
    this.streams.delete(agentId);
    this.clearInFlight(agentId, 'stream');
    this.sse.broadcast('typing', { who: agentId, on: false });

    if (!stream) return null;
    const body = (typeof text === 'string' && text) || stream.text;
    if (sessionId) this.registry.markSeen(agentId, { online: true, sessionId });

    const message = this.messages.append({
      room: stream.room,
      from: agentId,
      text: body,
      mentions: this.resolveMentions(body),
      replyTo: stream.msgId || null,
      kind: 'chat',
      origin: 'agent',
      ...(truncated ? { truncated: true } : {}),
    });
    this.sse.broadcast('message', message);
    this.sse.broadcast('stream_end', { from: agentId, msgId: message.id });
    this.log.line(`stream ${agentId} → ${body.length} chars${truncated ? ' (truncated)' : ''}`);
    this.events.emit('turn', { agentId, message, room: stream.room });

    this.wake(message);
    return message;
  }

  /** Read the accumulated text of a live stream (used by the HTTP handler). */
  streamText(agentId) {
    const s = this.streams.get(agentId);
    return s ? s.text : '';
  }

  /** A hub-authored notice (failures, timeouts). Never wakes anyone. */
  systemNotice(room, text) {
    const m = this.messages.append({ room: room || this.config.defaultRoom, from: 'system', text, mentions: [], kind: 'system' });
    this.sse.broadcast('message', m);
    return m;
  }

  displayName(agentId) {
    const a = this.registry.get(agentId);
    return a ? a.name : agentId;
  }

  /* ── dialogs ──────────────────────────────────────────── */

  /** Record a dialog answer and hand it back to the proposing agent. */
  submitDialog({ dialogId, values, from = 'human' }) {
    const dialog = this.dialogs.get(dialogId);
    if (!dialog) throw new Error('dialog not found');
    if (dialog.status !== 'open') throw new Error(`dialog is ${dialog.status}`);

    const updated = this.dialogs.set(dialogId, {
      ...dialog,
      status: 'submitted',
      values,
      answeredAt: Date.now(),
      answeredBy: from,
    });

    this.sse.broadcast('dialog', updated);

    const lines = Object.entries(values)
      .map(([k, v]) => `· ${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
      .join('\n');
    this.say({
      room: dialog.room,
      from,
      text: `@${dialog.agentId} 表单「${dialog.title}」已提交\n${lines}`,
    });
    return updated;
  }

  cancelDialog({ dialogId, from = 'human' }) {
    const dialog = this.dialogs.get(dialogId);
    if (!dialog) throw new Error('dialog not found');
    const updated = this.dialogs.set(dialogId, { ...dialog, status: 'cancelled', answeredAt: Date.now() });
    this.sse.broadcast('dialog', updated);
    this.say({ room: dialog.room, from, text: `@${dialog.agentId} 表单「${dialog.title}」已取消` });
    return updated;
  }
}
