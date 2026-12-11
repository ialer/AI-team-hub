#!/usr/bin/env node
/**
 * AI Team Hub — agent connector.
 *
 * Runs ON THE AGENT'S MACHINE. It holds one long-poll against the hub; when a
 * mention arrives it invokes the local agent through a driver and posts the
 * answer back. The hub never needs credentials to this machine.
 *
 * Drivers are the *same modules* the hub uses for push mode, so there is one
 * implementation per integration, not two: `driver` is an adapter id.
 *
 * Usage:
 *   node connectors/connector.mjs --config connectors/connector.json
 *   node connectors/connector.mjs --config ... --once     # one poll, for tests
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Register the built-in drivers (shared with the hub's push mode).
import '../server/adapters/builtin.mjs';
import { getAdapter, listAdapters } from '../server/adapters/index.mjs';
import { formatFeedback } from '../server/feedback.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Persist the hub contract to a fixed, read-only location on this machine. */
function writeContractFile(contract) {
  try {
    const dir = path.join(os.homedir(), '.ath', 'contracts');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'team-contract.md');
    const body = '---\nversion: ' + contract.version + '\nsha256: ' + contract.sha256 + '\n---\n\n' + contract.text + '\n';
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
    return file;
  } catch {
    return null;
  }
}

/* ── argv ─────────────────────────────────────────────── */
function parseArgv(argv) {
  const out = { once: false, verbose: false, config: null, help: false, worktree: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' || a === '-c') out.config = argv[++i];
    else if (a === '--worktree' || a === '-w') out.worktree = argv[++i];
    else if (a === '--once') out.once = true;
    else if (a === '--verbose' || a === '-v') out.verbose = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (!out.config && !a.startsWith('-')) out.config = a;
  }
  return out;
}

function usage() {
  console.log(`AI Team Hub connector

  node connectors/connector.mjs --config <file.json> [--once] [--verbose]

Config:
{
  "hub": "http://127.0.0.1:8899",
  "id": "my-agent",
  "token": "<token issued by the hub>",
  "driver": "cli-once | cli-json | openai-compat | http-webhook | command",
  "config": { /* driver specific */ }
}

Available drivers: ${listAdapters().map((a) => a.id).join(', ')}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeLog(verbose) {
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    if (verbose || !/^poll ok/.test(msg)) console.log(line);
  };
}

/* ══════════════════════════════════════════════════════
   Transports
   Two ways to receive a wake. Both hand the same payload to `onWake`, so the
   driver code below never knows which one is in use.
   ══════════════════════════════════════════════════════ */

/** Long poll: works anywhere, including a shell with curl. */
function startPollTransport({ hubBase, agentId, auth, onWake, log, stopFlag, once = false }) {
  return (async () => {
    while (!stopFlag.stopping) {
      let payload;
      try {
        const res = await fetch(
          `${hubBase}/api/agent/poll?agent=${encodeURIComponent(agentId)}`,
          { headers: auth, signal: AbortSignal.timeout(90_000) },
        );
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
        payload = JSON.parse(text);
      } catch (e) {
        log(`poll error: ${e.message}`);
        await sleep(3000);
        continue;
      }

      for (const ev of payload.events || []) {
        if (stopFlag.stopping) break;
        await onWake(ev, { sessionId: payload.sessionId });
      }

      if (once) return;
    }
  })();
}

/**
 * WebSocket: lower latency and lets the agent stream deltas on the same socket.
 * Requires a global WebSocket (Node 22+). Returns null when unavailable so the
 * caller can silently fall back to polling.
 */
function startWsTransport({ hubBase, agentId, token, onWake, log, stopFlag, onOpen }) {
  if (typeof WebSocket !== 'function') return null;

  const wsUrl = hubBase.replace(/^http/, 'ws')
    + `/ws?role=agent&agent=${encodeURIComponent(agentId)}&token=${encodeURIComponent(token)}`;

  const state = { ws: null, ready: false, stopped: false };
  let firstOpen = true;

  const connect = () => {
    if (stopFlag.stopping) return;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.ready = true;
      log('ws connected');
      // The first open is covered by the startup hello; every later one means the
      // hub restarted or dropped us, so re-read the contract instead of running
      // on the values this process was started with.
      if (!onOpen) return;
      if (firstOpen) { firstOpen = false; return; }
      void onOpen();
    });

    ws.addEventListener('message', async (e) => {
      let frame;
      try { frame = JSON.parse(e.data); } catch { return; }
      if (frame.event === 'hello') return;
      if (frame.event !== 'wake') return;
      try {
        await onWake(frame.data, { sessionId: frame.data.sessionId });
      } catch (err) {
        log(`wake handler error: ${err.message}`);
      }
    });

    ws.addEventListener('close', () => {
      state.ready = false;
      if (stopFlag.stopping) return;
      log('ws closed, reconnecting in 3s');
      setTimeout(connect, 3000);
    });

    ws.addEventListener('error', () => {
      // 'close' fires next and drives the reconnect.
    });
  };

  connect();

  return {
    state,
    stop() { state.stopped = true; try { state.ws?.close(); } catch { /* gone */ } },
    isReady: () => state.ready,
  };
}

/* ── main ─────────────────────────────────────────────── */
async function main() {
  const args = parseArgv(process.argv.slice(2));
  if (args.help) { usage(); return; }

  const configPath = args.config || path.join(HERE, 'connector.json');
  if (!fs.existsSync(configPath)) {
    console.error(`config not found: ${configPath}\nrun with --help for the format`);
    process.exit(2);
  }

  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const hubBase = (cfg.hub || 'http://127.0.0.1:8899').replace(/\/+$/, '');
  const agentId = cfg.id;
  const token = cfg.token;
  const driverId = cfg.driver || 'cli-once';
  const driverConfig = cfg.config || {};

  if (!agentId) throw new Error('config.id is required');
  if (!token) throw new Error('config.token is required');
  const driver = getAdapter(driverId);
  if (!driver) throw new Error(`unknown driver "${driverId}" — available: ${listAdapters().map((a) => a.id).join(', ')}`);

  const log = makeLog(args.verbose);

  // The hub's wake timeout is the single source of truth. A driver allowed to
  // run longer than the hub waits produces the worst case: the hub gives up,
  // the connector keeps the slot, and the next mention queues behind a turn
  // nobody is waiting for any more.
  let hubWakeMs = 0;

  // The hub publishes a *name*, not a path: it cannot know where this machine
  // puts its files. Resolve the name here, under the same home the contract
  // file uses. A local value still wins when an operator pins a directory.
  let worktreePath = args.worktree || cfg.worktree || '';
  if (worktreePath && !fs.existsSync(worktreePath)) {
    fs.mkdirSync(worktreePath, { recursive: true });
  }

  log(`connector up — agent=${agentId} driver=${driverId} hub=${hubBase}`);

  const auth = { 'X-Agent-Id': agentId, 'X-Agent-Token': token };
  let sessionId = cfg.sessionId || '';

  // Token usage this conversation has accumulated. The driver reports it per
  // turn; adding it up is what turns "the session feels long" into a number the
  // hub can act on. Kept on disk so a connector restart does not reset it.
  const usageFile = path.join(os.homedir(), '.ath', 'usage', agentId + '.json');
  let usage = { total: 0, turns: 0 };
  try { usage = { total: 0, turns: 0, ...JSON.parse(fs.readFileSync(usageFile, 'utf8')) }; } catch { /* first run */ }
  const addUsage = (u) => {
    if (!u) return;
    // Not a running sum: each turn's input already contains the whole
    // conversation, so every call reports "how long the session is right now".
    // Adding them would count the same history once per turn and hit the budget
    // in a handful of exchanges. Keep the largest figure seen.
    const reported = Number(u.totalTokens) || 0;
    if (reported > usage.total) usage.total = reported;
    usage.turns += 1;
    try {
      fs.mkdirSync(path.dirname(usageFile), { recursive: true });
      fs.writeFileSync(usageFile, JSON.stringify(usage, null, 2), 'utf8');
    } catch { /* a counter is not worth failing a turn over */ }
  };

  const api = async (pathname, init = {}, timeoutMs = 30_000) => {
    const res = await fetch(hubBase + pathname, { ...init, headers: { ...init.headers, 'X-ATH-Proto': '1' }, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return {}; }
  };

  /* Which code is this process actually running?
     A connector keeps the code it started with, so a release does not reach it
     until someone restarts it. Measured 2026-12-12: an agent sat on a two-day-old
     contract and the only way to notice was to SSH in and compare git hashes by
     hand. Reporting the hash and the start time makes that visible from the hub. */
  const localVersion = (() => {
    const out = { head: null, startedAt: Date.now() };
    try {
      // HERE is already path.dirname(fileURLToPath(import.meta.url)). Building it
      // from URL.pathname breaks on any path with a non-ASCII segment: the name
      // arrives percent-encoded, so D:\ai\项目\... never resolved and the version
      // read as "unknown" (measured 2026-12-12).
      const root = path.resolve(HERE, '..');
      const headFile = path.join(root, '.git', 'HEAD');
      const head = fs.readFileSync(headFile, 'utf8').trim();
      if (head.startsWith('ref: ')) {
        out.head = fs.readFileSync(path.join(root, '.git', head.slice(5)), 'utf8').trim().slice(0, 7);
      } else {
        out.head = head.slice(0, 7);
      }
    } catch { /* not a git checkout, or no permission: leave it null */ }
    return out;
  })();
  log(`code ${localVersion.head || 'unknown version'}`);

  /* Announce presence + session so the hub can route and persist it. */
  const hello = await api('/api/agent/hello', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, sessionTokens: usage.total, connector: localVersion }),
  });
  if (hello.sessionId) sessionId = hello.sessionId;
  if (!worktreePath && hello.worktree) {
    // path.basename defends against a hub that still sends an absolute path:
    // taking the last segment keeps the directory on this machine either way.
    const name = path.basename(String(hello.worktree).replace(/\\/g, '/'));
    worktreePath = path.join(os.homedir(), '.ath', 'worktrees', name);
    fs.mkdirSync(worktreePath, { recursive: true });
  }
  const applyHubLimits = (h) => {
    const sec = Number(h && h.limits && h.limits.wakeTimeoutSec) || 0;
    if (sec > 0) hubWakeMs = sec * 1000;
  };
  applyHubLimits(hello);
  log(`hello ok (session=${sessionId || 'none'})`);
  if (worktreePath) log(`worktree: ${worktreePath}`);

  /* Team contract: the hub hands it over on connect; this agent persists it
     locally and confirms the version it is now running on. */
  let contract = hello.contract || null;

  /** Persist the contract locally and report the version we now run on. */
  const applyContract = async (c) => {
    if (!c) return;
    const f = writeContractFile(c);
    log(`contract v${c.version} (${c.sha256.slice(0, 12)})${f ? ' -> ' + f : ' (not persisted)'}`);
    try {
      await api('/api/agent/contract-ack', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: c.version, sha256: c.sha256 }),
      }, 10_000);
    } catch (e) {
      log(`contract ack failed: ${e.message}`);
    }
  };

  await applyContract(contract);

  /** Re-read the contract after a reconnect; no-op when nothing changed. */
  const refreshContract = async () => {
    try {
      const h = await api('/api/agent/hello', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        // Carry the usage count too. After a hub restart the presence record is
        // rebuilt from this call, and a hello without it leaves the session
        // watermark reading zero until the next reply.
        body: JSON.stringify({ sessionId, sessionTokens: usage.total }),
      }, 15_000);
      if (h.sessionId) sessionId = h.sessionId;
      if (h.contract && (!contract || h.contract.sha256 !== contract.sha256)) {
        contract = h.contract;
        await applyContract(contract);
        log('contract refreshed after reconnect');
      }
    } catch (e) {
      log(`contract refresh failed: ${e.message}`);
    }
  };

  let stopping = false;
  const stopFlag = { get stopping() { return stopping; } };
  const stop = () => { stopping = true; log('stopping…'); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  /* Pick a transport.
     `transport: "ws"` in the config forces WebSocket; otherwise the connector
     uses it when the runtime has a global WebSocket, and silently falls back to
     long polling when it does not (Node < 22, or a blocked upgrade). */
  const wantWs = cfg.transport === 'ws' || cfg.transport === undefined;
  let wsTransport = null;
  if (wantWs) wsTransport = startWsTransport({
    hubBase, agentId, token,
    log,
    stopFlag,
    onWake: (ev, meta) => handleWake(ev, meta),
    onOpen: refreshContract,
  });

  if (wsTransport && !args.once) {
    log('transport: websocket');
    await new Promise((resolve) => {
      const tick = setInterval(() => {
        if (stopping) { clearInterval(tick); wsTransport.stop(); resolve(); }
      }, 200);
      tick.unref?.();
    });
  } else {
    wsTransport?.stop();
    log('transport: long-poll');
    await startPollTransport({
      hubBase, agentId, auth, log, stopFlag, once: args.once,
      onWake: (ev, meta) => handleWake(ev, meta),
    });
  }

  log('connector stopped');

  /* ── images on a wake ───────────────────────────────── */

  /**
   * Turn the images on a wake into something an agent can actually look at.
   *
   * Every CLI driver here takes text only, so the picture has to arrive as a
   * description plus a way to reach the bytes. Two paths, in order of
   * preference: a local copy (so a file-reading tool works directly) and the
   * absolute URL (so the agent can fetch it itself if the copy failed).
   *
   * Relative URLs are useless on this side of the wire — the hub's /api/file/…
   * means nothing without the hub's host — so everything is made absolute here.
   */
  /**
   * Keep the image cache from growing without bound.
   *
   * Content addressing means no duplicates, but every new picture is one more
   * file. Drop the oldest few hundred when the pile gets tall — a re-fetch is
   * one request, and the hub still holds the original.
   */
  function trimImageCache(dir, keep = 200) {
    try {
      const names = fs.readdirSync(dir).filter((n) => !n.endsWith(".part"));
      if (names.length <= keep) return;
      const stamped = names.map((n) => {
        const full = path.join(dir, n);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      }).filter(Boolean).sort((a, b) => a.mtime - b.mtime);
      for (const f of stamped.slice(0, stamped.length - keep)) {
        try { fs.unlinkSync(f.full); } catch { /* someone else got it */ }
      }
    } catch { /* a full cache is not a reason to fail a turn */ }
  }

  /**
   * Can the agent read a path on this machine?
   *
   * A `docker exec` driver runs the agent inside a container: the cache lives on
   * the host and that path does not exist on the agent's side. An
   * `openai-compat` driver talks HTTP and may be on another machine entirely.
   * Only a driver that spawns a process here shares this filesystem — for the
   * others a local path is not a shortcut, it is a guaranteed miss.
   */
  function agentSharesFilesystem() {
    const cmd = [driverConfig.command, ...(driverConfig.args || [])].join(' ');
    if (/docker\s+exec/.test(cmd)) return false;
    if (driverId === 'openai-compat') return false;
    return true;
  }

  async function imageBlock(images) {
    if (!Array.isArray(images) || !images.length) return '';
    const shared = agentSharesFilesystem();
    const dir = path.join(os.homedir(), '.ath', 'images');
    const lines = [];

    for (let i = 0; i < images.length; i++) {
      const img = images[i] || {};
      const raw = String(img.url || '');
      if (!raw) continue;
      const abs = /^https?:\/\//.test(raw) ? raw : hubBase.replace(/\/$/, '') + raw;

      const dims = img.w && img.h ? ' ' + img.w + '×' + img.h : '';
      const alt = img.alt ? ' "' + String(img.alt).slice(0, 80) + '"' : '';
      lines.push('图' + (i + 1) + dims + (img.mime ? ' ' + img.mime : '') + alt);

      // Only pay for a download when the agent can open the result. Content
      // addressing means a cached copy is always the same bytes as the hub's.
      let local = '';
      if (shared) {
        try {
          const name = String(img.key || raw.split('/').pop() || '').replace(/^.*\//, '');
          if (name) {
            local = path.join(dir, name);
            if (!fs.existsSync(local)) {
              fs.mkdirSync(dir, { recursive: true });
              const res = await fetch(abs, { signal: AbortSignal.timeout(10_000) });
              if (res.ok) {
                const buf = Buffer.from(await res.arrayBuffer());
                fs.writeFileSync(local + '.part', buf);
                fs.renameSync(local + '.part', local);
              } else {
                local = '';
              }
            }
          }
        } catch {
          // A download that fails costs the local path, not the turn.
          local = '';
        }
      }

      if (local) lines.push('  本地 ' + local);
      lines.push('  原址 ' + abs);
    }

    if (!lines.length) return '';
    if (shared) trimImageCache(dir);
    const how = shared
      ? '（用图片读取工具打开「本地」那个文件；本地缺失时用「原址」下载。不要凭文件名或尺寸猜内容）'
      : '（你在容器或远程机器里，本地路径对你不可见——直接下载「原址」再看。不要凭文件名或尺寸猜内容）';
    return `【附图 ${images.length} 张 — 回答前先看图】\n${lines.join('\n')}\n${how}\n\n`;
  }

  /* ── one wake → one reply ───────────────────────────── */
  /**
   * Keep the newest N turn streams, drop the rest.
   *
   * A dump is only useful for the turn that just went wrong, and a connector
   * that runs for weeks would otherwise grow a directory of them forever.
   */
  function trimDumps(dir, keep = 40) {
    try {
      const names = fs.readdirSync(dir).filter((n) => n.endsWith('.out'));
      if (names.length <= keep) return;
      const stamped = names
        .map((n) => ({ n, m: fs.statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => a.m - b.m);
      for (const { n } of stamped.slice(0, stamped.length - keep)) {
        const base = path.join(dir, n.slice(0, -'.out'.length));
        for (const ext of ['.out', '.err']) {
          try { fs.unlinkSync(base + ext); } catch { /* another turn may hold it */ }
        }
      }
    } catch { /* a full dump directory is not a reason to fail a turn */ }
  }

  async function handleWake(ev, meta = {}) {
    const started = Date.now();
    log(`wake #${ev.msgId} from ${ev.from}: ${String(ev.text || '').slice(0, 60)}`);
    // Where this turn's raw stream can be found afterwards. Best effort: a
    // connector that cannot write a dump still answers.
    let dumpDir = '';
    try {
      dumpDir = path.join(os.homedir(), '.ath', 'dumps');
      fs.mkdirSync(dumpDir, { recursive: true });
      trimDumps(dumpDir);
    } catch {
      dumpDir = '';
    }
    try {
      const contractPrefix = contract
        ? `【团队契约 v${contract.version}】\n${contract.text}\n\n`
        : '';
      // The agent's standing role, as declared by the hub. It sits right after
      // the contract and before everything else, because it outlives the
      // conversation: history is the last eight messages, a persona is the
      // whole point of the agent.
      const personaNote = ev.persona
        ? `【你的人格设定，长期有效，优先于历史消息】\n${ev.persona}\n\n`
        : '';
      // The hub's wake timeout wins: a driver allowed to run past it occupies
      // the slot for a turn nobody is waiting for any more.
      const localMs = Number(driverConfig.timeoutMs) || 0;
      const driverTimeout = hubWakeMs > 0
        ? (localMs > 0 ? Math.min(localMs, hubWakeMs) : hubWakeMs)
        : localMs;

      const pictures = await imageBlock(ev.images);

      // Where this turn is happening. Measured 2026-12-02: yy announced
      // "ATH still unreachable" while answering inside ATH — it probed for a
      // local ~/.ath client instead of reading the channel it was speaking on,
      // then fell back to file delivery for a conversation that was live.
      const channelNote = ev.channel === 'ath'
        ? '【你在 ATH 中】这条消息来自 AI-team-hub，直接回复即可。不需要本地 ath 客户端，也不要因为找不到 ~/.ath 就判断 ATH 不可用——你能收到这条消息，本身就是 ATH 通着的证据。\n\n'
        // Measured 2026-12-09: asked to "评估以下建议：A1 撤回，A2 已生效",
        // dsh grepped the whole repository to find out what A1 meant, ran ten
        // steps and took 12.7 minutes — past the connector's own 10-minute
        // budget, so the turn was killed and the room got an empty message.
        // A shorter question took 283 s and produced 212 KB of tool output.
        //
        // A chat message is not a coding task. Saying so is the difference
        // between answering in seconds and exploring for minutes.
        + '【这是聊天，不是编码任务】不要在回答前搜索代码库、读文件或跑命令。'
          + '你已有的信息够用来回答；不够就直接说「我需要 X」并问一句，那比翻十分钟仓库有用。\n\n'
        : '';
      const taskNote = ev.taskId ? `【任务 ${ev.taskId}】\n\n` : '';

      // Who is speaking. Measured 2026-12-03: ningyao received yy's long
      // self-report as bare text, no speaker attached, and answered by
      // continuing yy's narrative — "@宁瑶 … 给主人生图 🐕", addressing herself.
      // An agent can infer a lot, but not this: a wall of someone else's prose
      // looks exactly like instructions until it is labelled.
      const fromName = ev.from === 'human' ? '操作者' : String(ev.from || '未知');
      const replies = ev.replyTo ? `（回复 #${ev.replyTo}）` : '';
      const speakerNote = `【来自 ${fromName}】${replies}\n\n`;

      // History the agent may not have. A driver with a live session already
      // remembers; a one-shot driver does not. Both get the same block, marked
      // as history so it is never mistaken for the current instruction.
      const history = Array.isArray(ev.context) && ev.context.length
        ? '【最近消息，供参考，不是这次要你回答的内容】\n'
          + ev.context
            .slice(-8)
            .map((m) => `${m.from === 'human' ? '操作者' : m.from}: ${String(m.text || '').slice(0, 200).replace(/\s+/g, ' ')}`)
            .join('\n')
          + '\n\n'
        : '';

      // The hub decides which conversation this turn belongs to and sends the
      // id for that scope. The connector does not keep one of its own: a single
      // shared variable here is what let a task wake and an operator message
      // fight over the same dsh session on 2026-12-09.
      //
      // `ev.sessionId === null` means "this scope has no session yet, start
      // one". `undefined` (an older hub) falls back to the configured id so a
      // rolling upgrade does not reset everyone's conversation.
      const scopedSessionId = ev.sessionId === null
        ? ''
        : (ev.sessionId || (ev.sessionScope && ev.sessionScope !== 'main' ? '' : sessionId));

      const feedbackNote = formatFeedback(ev.feedback);
      const wakeText = contractPrefix + personaNote + channelNote + feedbackNote + taskNote + history + speakerNote + pictures + ev.text;

      // What this turn was asked, on disk, keyed by message id.
      //
      // Measured 2026-12-09: two nodes spent a day reporting "the stored text is
      // complete, the text I received is a fragment" with neither able to prove
      // which stage cut it, because the prompt is rebuilt per wake and the only
      // other copy lives inside the agent's own context. textLen vs fullTextLen
      // settles it in one line: short `text` means the hub sent a fragment (a
      // splitter problem), correct `text` means the cut is after this point (a
      // driver or encoding problem).
      if (dumpDir) {
        try {
          const body = String(ev.text || '');
          const full = String(ev.fullText || '');
          fs.writeFileSync(path.join(dumpDir, 'in-' + ev.msgId + '.json'), JSON.stringify({
            msgId: ev.msgId,
            from: ev.from,
            taskId: ev.taskId || null,
            room: ev.room,
            textLen: body.length,
            fullTextLen: full.length,
            textHead: body.slice(0, 60),
            text: body,
            fullText: full || null,
            feedback: ev.feedback || null,
            promptLen: wakeText.length,
          }, null, 2), 'utf8');
        } catch { /* a dump that fails must not fail the turn */ }
      }
      const wakeConfig = {
        ...driverConfig,
        // An operator who pinned a cwd means it. The worktree is the default,
        // not an override: silently moving a working directory would move the
        // agent's session store with it and reset its memory.
        ...(driverConfig.cwd || !worktreePath ? {} : { cwd: worktreePath }),
        ...(driverTimeout > 0 ? { timeoutMs: driverTimeout } : {}),
        // Keep the exact bytes of this turn on disk.
        //
        // Measured 2026-12-09: a message answered in 12 s from a terminal came
        // back empty through this connector, and every hypothesis about why
        // needed a new round trip because wakeText is rebuilt per message — the
        // evidence of the failed turn was already overwritten by the next one.
        ...(dumpDir ? { dumpPath: path.join(dumpDir, 'wake-' + ev.msgId) } : {}),
      };

      // Images go before the question: an agent that reads "what is wrong in
      // this screenshot" before learning there is a screenshot answers blind.

      let result = await driver.wake({ text: wakeText, sessionId: scopedSessionId, config: wakeConfig });



      /* Self-heal an empty turn.
         Measured 2026-12-09: two conversations started answering with 0 chars
         after a failed turn had been written into them — 91 s of work, nothing
         out. Retrying the same session reproduced it; starting a fresh one
         answered immediately. A conversation that cannot speak is worse than
         a lost conversation, so drop the binding and try once more.
         The hub owns the binding, so the reset goes through its endpoint. */
      if (!String(result.text || '').trim() && !result.error) {
        // Measured 2026-12-09: a long message carrying the contract plus the
        // message history came back as final with text '' while the model had
        // spent 3378 output tokens on reasoning. The same text answered
        // normally when the contract and history were left out. So retry
        // lean before giving up: speaker + question, nothing else.
        log('empty turn on #' + ev.msgId + ' (' + wakeText.length + ' chars) - retrying lean');
        await api('/api/agent/session/reset', {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: ev.sessionScope || 'main' }),
        }).catch((e) => log('session reset failed: ' + e.message));

        const leanText = speakerNote + pictures
          + '【你在 ATH 中，这是聊天。直接回答，不要搜索代码库。】\n\n'
          + ev.text;
        const leanConfig = wakeConfig.dumpPath
          ? { ...wakeConfig, dumpPath: wakeConfig.dumpPath + '-lean' }
          : wakeConfig;
        result = await driver.wake({ text: leanText, sessionId: '', config: leanConfig });
        log('lean retry #' + ev.msgId + ': ' + String(result.text || '').length + ' chars (full was ' + wakeText.length + ')');

        if (!String(result.text || '').trim()) {
          // A blank bubble tells the reader nothing. Say what happened.
          const outTok = (result.usage && result.usage.outputTokens) || '?';
          result = { ...result, text: '（这条我没能生成回复：模型把 ' + outTok
            + ' 个输出 token 全用在思考上，正文是空的。原文 ' + wakeText.length
            + ' 字符。把它拆成几条重发通常能过。）' };
        }
      }
      // Only the operator's own thread updates the local fallback. A task
      // thread's id is the hub's business; remembering it here is how one
      // conversation ends up resuming another.
      const isMainScope = !ev.sessionScope || ev.sessionScope === 'main';
      if (result.sessionId && isMainScope) sessionId = result.sessionId;
      addUsage(result.usage);

      await api('/api/agent/reply', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgId: ev.msgId,
          text: result.text,
          // Report the id dsh actually used, and say which thread it belongs
          // to. The hub used to re-derive the scope from msgId, which silently
          // fell back to 'main' whenever the lookup missed.
          sessionId: result.sessionId || scopedSessionId || undefined,
          sessionScope: ev.sessionScope || 'main',
          sessionTokens: isMainScope ? usage.total : undefined,
        }),
      });
      log(`reply #${ev.msgId} sent (${String(result.text || '').length} chars, ${Date.now() - started}ms)`);
    } catch (e) {
      log(`driver error on #${ev.msgId}: ${e.message}`);
      await api('/api/agent/reply', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgId: ev.msgId,
          text: `⚠️ 处理失败：${String(e.message).slice(0, 300)}`,
          sessionId: scopedSessionId || undefined,
          sessionScope: ev.sessionScope || 'main',
          // Visible to the operator, but never a turn: without this the deep
          // reply rule prepends @ to the notice and it wakes its author back
          // into the same failure, forever (45 messages, 2026-12-09).
          noWake: true,
        }),
      }).catch(() => { /* the hub already knows */ });
    }
  }
}

main().catch((e) => {
  console.error(`fatal: ${e.stack || e.message}`);
  process.exit(1);
});
