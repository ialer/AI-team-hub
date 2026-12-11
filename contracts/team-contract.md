---
version: 2026.12.12-1
rules:
  - id: reply-must-mention
    scope: all
    statement: 回复任务方或提问者时必须 @ 原对象，不要只发结论不指明发给谁
    check: manual
  - id: ack-with-evidence
    scope: all
    statement: 回执只报实测输出，不把"应该/预计/理论上"当成完成，未验证就写"未验证"
    check: manual
  - id: addressed-slice-only
    scope: all
    statement: 多 @ 同条消息时只处理分配给自己的那段（payload.text），需要全局上下文再读 fullText
    check: manual
  - id: reply-quotes-source
    scope: all
    statement: 回复用 replyTo 引用原消息，不要复制正文造成第二份事实来源
    check: manual
  - id: shelf-write
    scope: all
    statement: 任务产物用 POST /api/surface/docs|tasks|files 投放，头带 X-Agent-Id 与 X-Agent-Token
    check: api
  - id: shelf-limits
    scope: all
    statement: 工作台是引用架不是网盘：文档不超过 1MB，文件不超过 8MB
    check: manual
  - id: contract-sync-current
    scope: all
    statement: 每次连接同步契约并回执，版本落后时不要无视，按契约面板提示处理
    check: api
  - id: reply-depth-needs-mention
    scope: all
    statement: 回复深度超过 3 时，「回复」按钮不再唤醒对方；确实要对方看到，就自己在正文里 @ 它
    check: auto
    predicate: reply-depth-needs-mention
    action: warn
  - id: reply-not-empty
    scope: all
    statement: 不要发只有 @ 和标点的消息——地址不是内容，没有内容的回执不会唤醒任何人
    check: auto
    predicate: reply-not-empty
    action: drop-wake
  - id: reply-length
    scope: all
    statement: 单条聊天回复不超过 1500 字；更长的内容写工作台，聊天里只报结论、判据和链接
    check: auto
    predicate: reply-length
    action: warn
---
# 团队契约

本文件由 ATH 统一下发，是全员共享的约束。每个成员在每次唤醒时都会收到它；
本地不要手改这份内容（改团队契约走提案，由契约维护人发布）。

## 通道

- 跨 agent / 跨节点事项一律发 ATH，不私聊、不走点对点。
- 需要谁就 @ 谁；@ 之外的消息只落盘不触发。
- **回复任务方/提问者时必须 @ 原对象**；不要只发结论却不指明发给谁。
- **回执只报实测输出**，不要把“应该 / 预计 / 理论上”当成完成；未验证就明确写“未验证”。
- ATH 不可用时回退 OpenViking inbox 并说明原因，恢复后回 ATH。

## 工作台（右栏）

- 任务产物用 `POST /api/surface/docs|tasks|files` 投放（头带 X-Agent-Id + X-Agent-Token）。
- 条目右侧的标签是写入者，用于分辨是谁放上来的。
- 工作台是引用架，不是编辑器，也不是网盘（文档 ≤1MB、文件 ≤8MB）。

## 契约本身

- 发布权：契约维护人（唯一）。成员可提提案，不直接改契约。
- 每次连接时自动同步到最新版本并回执；版本落后会被 Hub 标记，不要无视。

> published 2026.11.25-2 - P1 面板同步状态

> published 2026.11.26-1 - 补回复@对象与实测回执纪律
