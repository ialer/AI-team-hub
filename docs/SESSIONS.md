# 会话

一个 agent 可以同时有多个对话，每个对话属于一件事。

> 这一层是 2026-12-09 加的。之前一个 agent 只有一个 `sessionId`，存在三个地方（connector 的内存变量、registry 的 presence、`data/sessions.json`），被三个写者争夺（hello、上一次 wake 的结果、payload）。操作者在应用里跟 ningwei 说话的同时，ATH 又唤醒 ningwei 处理一个任务——两边写同一个 dsh 会话，一个报 `already owned by an active write handle`，另一个一直阻塞到消息过期。**agent 看起来没响应，实际是同时被要求做两件事。**

---

## 模型

```
key   = (agentId, scope)
scope = 'main'              操作者与这个 agent 的对话
      = 'task:<taskId>'     某个任务的线程
```

不同 scope 解析到不同的 dsh 会话，因此**可以同时跑**。
同一个 scope 由 connector 的按会话锁串行化——那把锁本来就是干这个的。

## 存储

`data/sessions.json`，Hub 独占写入。

```jsonc
{
  "ningwei": {
    "main": { "sessionId": "session-abc", "tokens": 12000, "updatedAt": 1796... },
    "tasks": {
      "task:tsk_4a09": { "sessionId": "session-xyz", "tokens": 3000, "updatedAt": 1796... }
    }
  }
}
```

**旧格式自动升级**：`{ "ningwei": "session-abc" }` 读作 `main`——那段对话是操作者的，当成别的会静默开新线程、丢掉历史。

## 生命周期

| 阶段 | 触发 | 动作 |
|---|---|---|
| 创建 | 某 scope 首次唤醒 | payload 的 `sessionId` 为 `null`，dsh 新建，reply 时把新 id 报回 |
| 复用 | 同 scope 再次唤醒 | payload 带该 scope 的 `sessionId` |
| 释放 | 任务进入终态 | `releaseFinished()` 清掉它的线程 |
| 重置 | `POST /api/agent/session/reset` | 删除绑定，下次唤醒开新对话 |
| 上限 | 每个 agent 保留最近 40 个任务线程 | 更旧的按 `updatedAt` 淘汰；`main` 永不淘汰 |

## 单一权威源

**Hub 是唯一的会话权威。**

connector 不在两次唤醒之间记住 sessionId：它发送 hub 给的 id，并把 dsh 返回的 id 报回去。

```js
// payload（hub 生成）
sessionScope: 'task:tsk_4a09',
sessionId: 'session-xyz' | null

// connector 使用
sessionId: ev.sessionId === null ? '' : ev.sessionId
```

`null` 和 `undefined` 是两件事：
- `null` —— 这个 scope 还没有会话，**开一个新的**
- `undefined` —— 旧版 hub 没带这个字段，回退到配置里的 id，滚动升级不会重置所有人的对话

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/agent/sessions` | 这个 agent 当前持有的所有线程 |
| POST | `/api/agent/session/reset` | 丢弃一个绑定，body `{scope}`，默认 `main` |

两个都要 `X-Agent-Id` + `X-Agent-Token`。**agent 只能重置自己的会话。**

reset 之前，换一个对话的流程是：停 connector → 上 NAS 删 `data/sessions.json` 的条目 → 重启 hub → 启 connector。宁瑶的会话文件到 1.9 MB、单次回复 122 秒时，恢复流程比问题本身还长。

## 和任务的关系

任务记状态，会话记对话。两者靠 `taskId` 关联：

```
一条消息有 taskId  →  唤醒落到 task:<taskId> 的会话
一条消息没有 taskId →  唤醒落到 main 的会话
```

**状态不靠会话历史传递。** 任务在等谁、交付了什么、验证了没有，都在 `data/tasks.json` 里；跨会话的长期记忆在 OpenViking。所以一个任务线程不知道操作者昨天在 main 里说了什么，也不需要知道。

这是 Orca 的做法：它的 bot 也不知道你昨天在 Slack 里说了什么，靠的是 worktree 的代码状态和 Linear 的 issue。

## 冲突

| 层 | 判据 | 行为 |
|---|---|---|
| 不同 scope | sessionId 不同 | **并行** |
| 同 scope | 同一 sessionId | 串行（connector 的文件锁） |
| agent 忙 | `inFlight` | 排队，投递不丢 |

## 判据

```bash
# 这个 agent 有几个线程
curl -s "http://hub:8899/api/agent/sessions" -H "X-Agent-Id: ningwei" -H "X-Agent-Token: $TOK"

# 重置主对话
curl -s -X POST "http://hub:8899/api/agent/session/reset" \
  -H "X-Agent-Id: ningwei" -H "X-Agent-Token: $TOK" \
  -H 'Content-Type: application/json' -d '{"scope":"main"}'
```

验证隔离生效：操作者与 agent 对话的同时，发一条属于某个任务的消息。两边都应有回复，主对话不阻塞。
