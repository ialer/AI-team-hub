# 定时任务

Hub 内置一个零依赖的 cron 调度器。规则写在 `data/scheduler.json`，**改完重启 Hub 生效**（没有配置 API，也没有热重载）。

```jsonc
[
  {
    "id": "daily-note",
    "cron": "0 9 * * *",
    "enabled": true,
    "room": "team",
    "callback": {
      "type": "surface",
      "target": "docs",
      "content": "# 今日计划\n- 巡检\n- 复盘"
    }
  }
]
```

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | 规则标识，也是回调的默认产物名 |
| `cron` | ✅ | 五段：分 时 日 月 周。支持 `*`、列表 `1,15`、范围 `9-17`、步进 `/5` |
| `enabled` | | 默认 `true`；`false` 时保留规则但不触发 |
| `room` | | 消息类回调发到哪个房间，默认 `team` |

## 四类回调

`callback.type` 决定触发后做什么。不写 `callback` 等同 `{"type":"message"}`。

| type | 作用 | 关键字段 |
|---|---|---|
| `message` | 往房间发一条消息 | `message`（正文） |
| `surface` | 写进右栏工作台 | `target`：`docs` 或 `tasks`；`content`（docs）、`title`/`status`（tasks） |
| `webhook` | POST 到外部地址 | `url`、`body`、`timeoutMs`（默认 10 秒） |
| `chain` | 触发另一条规则 | `nextRuleId` |

`surface` 写进 docs 时，面板里的作者显示为 **调度器**，`/api/surface/docs` 能查到 `by`/`byName`。写 tasks 按 `id` upsert，连跑多次只有一行。

## 行为约定

- **每分钟最多触发一次**。内部每 15 秒检查一遍，同一分钟内重复检查会被跳过。
- **同一条规则不会并发**。上一分钟的回调还没结束（比如 webhook 卡在超时里），这一分钟只记一条 `still running, skipping`，不会起第二个实例。
- **一条规则失败不影响其他规则**。回调抛错写进 `hub.log`，进程继续跑。
- **`scheduler.json` 解析失败会记日志**并当作零规则启动，不会静默。
- 调度器在服务器**开始监听之后**才启动，所以规则产出文档时 Hub 已经能对外服务。

## 怎么确认它在跑

```bash
# 1. 看规则有没有被加载（写错 JSON 这里会报）
docker compose logs --tail=30 | grep scheduler

# 2. 手动放一条每分钟的规则，等 1 分钟
# 3. 看产物
curl -s http://127.0.0.1:8899/api/surface/docs
```

## 不做什么

- 不跑动态逻辑：`content` 是静态字符串，规则不会去执行命令或读文件。要动态内容，让被唤醒的 agent 自己写工作台。
- 不做分布式调度：每个 Hub 实例各跑各的规则文件。
- 不做补跑：Hub 停机期间错过的触发不会补。
