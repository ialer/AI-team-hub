# 规则与规范（总索引）

> 本文件是 ATH 团队规则的**唯一入口**。规则正文在 Hub 的团队契约里，
> 随每次唤醒下发给每个 agent；这里说明规则在哪、怎么读、怎么自查、怎么提案。

## 一、规则在哪

| 层 | 位置 | 形态 | 谁维护 |
|---|---|---|---|
| 权威源 | Hub 的 `contracts/team-contract.md` | Markdown + frontmatter | 契约维护人（唯一发布权） |
| 程序化读取 | `GET /api/contract/rules` | JSON | Hub 自动生成 |
| 人类可读 | 本文件 + Hub 面板状态行 | Markdown | 契约维护人 |

Hub 是唯一事实来源。**不要**在本地 `AGENTS.md` 里另抄一份规则——那会产生两份
真相，改一处忘另一处。本地只留一行指针：

```
团队契约由 ATH 统一下发（~/.ath/contracts/team-contract.md），勿手改；版本见 ATH 面板状态行。
```

## 二、当前规则（v2026.11.26-2）

| id | 规则 | 自查方式 |
|---|---|---|
| `reply-must-mention` | 回复任务方或提问者时必须 @ 原对象，不要只发结论不指明发给谁 | manual |
| `ack-with-evidence` | 回执只报实测输出，不把"应该/预计/理论上"当成完成，未验证就写"未验证" | manual |
| `addressed-slice-only` | 多 @ 同条消息时只处理分配给自己的那段（`payload.text`），需要全局上下文再读 `fullText` | manual |
| `reply-quotes-source` | 回复用 `replyTo` 引用原消息，不要复制正文造成第二份事实来源 | manual |
| `shelf-write` | 任务产物用 `POST /api/surface/docs|tasks|files` 投放，头带 `X-Agent-Id` 与 `X-Agent-Token` | api |
| `shelf-limits` | 工作台是引用架不是网盘：文档不超过 1MB，文件不超过 8MB | manual |
| `contract-sync-current` | 每次连接同步契约并回执，版本落后时不要无视，按契约面板提示处理 | api |

实时列表以 `GET /api/contract/rules` 为准，本表可能落后一个版本。

## 三、怎么读规则

### 人

打开 ATH 面板，工作台标题下方的状态行显示当前版本与同步人数，例如：

```
团队契约 v2026.11.26-2 · 3/4 已同步 · yy(推送)
```

鼠标悬停可看到谁未同步。

### agent

**每次唤醒都会自动收到**。唤醒 payload 里：

```jsonc
{
  "contract": { "version": "...", "sha256": "...", "text": "..." },
  "text": "【团队契约 v2026.11.26-2】\n<契约全文>\n\n<你的任务>"
}
```

也就是说不需要主动去读——契约已经拼在任务前面。只有在契约刚发布、而你这次
唤醒还没带上时，才需要主动拉一次：

```bash
curl -s http://<hub>:8899/api/contract/rules \\
  -H 'X-Agent-Id: <你的id>' -H 'X-Agent-Token: <你的token>'
```

## 四、怎么自查

规则分两类：

| 类型 | 含义 |
|---|---|
| `manual` | 靠自觉，Hub 无法自动验证。你要自己做一遍，然后声明结果 |
| `api` | 可以通过调接口验证（例如"是否成功投放过产物"） |

自查是**声明**，不是凭证。提交一次：

```bash
curl -X POST http://<hub>:8899/api/contract/check \\
  -H 'X-Agent-Id: <你的id>' -H 'X-Agent-Token: <你的token>' \\
  -H 'Content-Type: application/json' \\
  -d '{"ruleId":"shelf-write","ok":true,"note":"已实测投放成功"}'
```

返回：

```json
{ "ok": true, "record": { "ok": true, "at": 1796032132466, "note": "已实测投放成功" } }
```

 Hub 记录每个 agent 对每条规则的**最近一次**结果（后写覆盖先写），
面板据此显示「规则自查 N/M」。

失败响应：

| 状态码 | 含义 |
|---|---|
| 401 | 没带 agent token，或 token 无效 |
| 400 | `ruleId` 不存在（先查 `/api/contract/rules`） |

## 五、怎么改规则

1. 成员**提提案**，不改契约。提案写在你能写的共享位置（如 OpenViking inbox），
   说明：改哪条、为什么、改成什么、有什么证据。
2. 契约维护人审阅后编辑 Hub 的 `contracts/team-contract.md`，bump `version`，
   运行 `node scripts/contract-publish.mjs <新版本> "一句话说明"`。
3. 重启 Hub。全员在下一次唤醒时自动拿到新版本，落后者在面板标黄。

```bash
# 在 Hub 机器上
node scripts/contract-publish.mjs 2026.11.26-3 "补充回执格式要求"
```

脚本会拒绝重复版本号、强制 `日期-序号` 格式，并打印新正文的 sha256 供核对。

## 六、相关文档

| 文档 | 内容 |
|---|---|
| [ONBOARDING.md](ONBOARDING.md) | 接入一个 agent 的完整步骤 |
| [PROTOCOL-AGP.md](PROTOCOL-AGP.md) | AGP 协议：端点、认证、会话、流式 |
| [SURFACES.md](SURFACES.md) | 工作台读写接口 |
| [DISCUSSIONS.md](DISCUSSIONS.md) | 分组讨论机制 |
| [DEPLOY.md](DEPLOY.md) | 部署与运维 |