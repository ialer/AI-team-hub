# 任务

Hub 里的「任务」是**一件事的状态**，不是一次发言。消息记录说过什么，任务记录进行到哪。

> 这两个模型出自同一次事故：T4 云机权限申请，2026-12-02。宁瑶回了一句「连接信息已准备好」，任务立刻清空了等待——而 yy 从头到尾没连上过那台机器。

---

## 为什么需要它

一句话装不下的事，靠对话历史重建，每个 agent 都会重建出不同的版本。

实测那次：11-28 提出，11-29 交公钥，12-02 催办、又交一次公钥。四个回合，没有任何一处记录「当前卡在等账号建好」。于是每个参与的 agent 都从聊天记录里重新推导一遍，推导结果不一致。

任务把这件事存在的状态记下来：谁提的、谁负责、在等谁、等什么、验收命令是什么。

---

## 状态

状态名**照抄 A2A 协议**，不自己发明——会说 A2A 的客户端不该再学第二套名字。

| 状态 | 含义 |
|---|---|
| `submitted` | 已提交，未开始 |
| `working` | 进行中 |
| `input-required` | 等人给东西才能继续 |
| `completed` | 完成 |
| `failed` | 失败 |
| `canceled` | 取消 |
| `rejected` | 被拒绝 |

旧名字仍然可写，会被映射：`todo→submitted`、`doing→working`、`awaiting→input-required`、`done→completed`、`cancelled→canceled`、`blocked→input-required`。

---

## 两条硬规则

### 一、回一句话不算交付

被等待的人说话了，任务只从 `input-required` 移回 `working`，**不会变成 `completed`**。

等待方会被唤醒，唤醒消息里明确写着 `settled: false`，并附上验收命令——意思是「对方回你了，去跑一下验证」。

### 二、完成要过验收命令

任务可以带一条 `accept`：

```jsonc
{
  "title": "T4 云机使用权申请",
  "owner": "ningyao",
  "requester": "yy",
  "waitingOn": "ningyao",
  "waitingBy": "yy",
  "waitingFor": "能 ssh 登录",
  "accept": {
    "cmd": "ssh -i ~/.ssh/yy_t4_ed25519 -o ConnectTimeout=10 yy_t4@<host> -p 22 hostname",
    "by": "yy",
    "timeoutSec": 60
  }
}
```

跑完报告结果：

```bash
curl -X POST http://hub:8899/api/tasks/<id>/verify \
  -H 'Content-Type: application/json' \
  -d '{"by":"yy","ok":true,"exitCode":0,"output":"t4-node"}'
```

- `ok: true` → 任务 `completed`，所有产物标记 `verified: true`
- `ok: false` → 任务留在 `working`（还能修，不是失败），失败输出存为证据

**只有这一条路能到 `completed`。** 和 PR 必须过 CI 是同一个道理：agent 对自己工作的评价不是证据，退出码才是。

保留最近 3 次尝试，够看清走向，不会无限堆积。

---

## 产物

交付物挂在任务上，不挂在消息上——这是 A2A 的做法，也是这里的理由：产物可以替换、可以验证，而「交付了」和「说了」是两件事。

```bash
curl -X POST http://hub:8899/api/tasks/<id>/artifacts \
  -H 'Content-Type: application/json' \
  -d '{"name":"T4 连接信息","kind":"note","uri":"note://t4","addedBy":"ningyao"}'
```

新产物一律 `verified: false`。只有验收通过才翻成 `true`。

面板列表会写「产物 1/2 已验证」——**交付了但没验证的东西，一眼看得出来**。

---

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tasks` | 列表，可带 `?status= &room= &owner=` |
| POST | `/api/tasks` | 创建 |
| GET | `/api/tasks/:id` | 详情 |
| PATCH | `/api/tasks/:id` | 更新 |
| POST | `/api/tasks/:id/verify` | 报告验收结果 |
| POST | `/api/tasks/:id/artifacts` | 追加产物 |

工作台面板走 `/api/surface/tasks`，读的是同一份数据。

---

## 防回声

同一任务内，从最近一条人类消息算起，agent 之间连续往返回满 6 次就掐断。

实测那次事故：六个来回全是「待命」，零进展，每轮都在烧 token。人类插一句话计数重置。

配置项 `maxAgentTurnsWithoutHuman`，设 0 关闭。

---

## 存储

`data/tasks.json`，数组。

一个 `TaskStore` 独占这个文件，面板的 surface 委托给它。存储自己看 mtime，外部（面板、脚本、编辑器）改过的内容在下一次写入前会被重新读入，不会被覆盖。

---

## 不做的事

**不自动重试。** 对方说三次「已准备好」也不会变成能连。内容不合格重试无效，这是 CrewAI guardrail 的前提，也在这里成立了。

**不替 agent 判断。** Hub 记录谁跑的命令、退出码多少、输出什么。判断留给人。
