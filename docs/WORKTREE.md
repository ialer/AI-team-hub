# 隔离工作区（worktree）

每个 agent 有一个自己的工作目录，避免同机多 agent 互相踩文件。

## 它是怎么定位的

**Hub 只下发名字，路径由各端自己解析。**

```
hello → { "worktree": "ningxi" }
connector → ~/.ath/worktrees/ningxi      # 本机解析
```

Hub 不知道 connector 跑在哪台机器、哪个容器里。早期版本让 Hub 下发绝对路径（如 `/app/worktree/ningxi`），结果宿主机上根本没有 `/app`，connector 拿它当 driver 的 cwd，`spawn` 报 `docker ENOENT`——**报错指向了完全不相关的东西**。两个 agent 因此失联。

connector 对收到的值做 `path.basename`，所以即使 Hub 仍下发路径也只会取最后一段，不会崩。

## 覆盖

connector 配置里的 `worktree` 优先于 Hub 下发的名字：

```json
{ "id": "ningxi", "worktree": "/data/worktree/ningxi" }
```

这个值同时是 **driver 进程的 cwd** 和（如果 driver 是 `docker exec`）`-w` 的来源——但两者不总是一致，见下。

## 边界：什么时候它不起作用

| 场景 | worktree 是否有效 | 原因 |
|---|---|---|
| 本机直接跑 driver（`command` / `cli-once` / `cli-json` 在本机执行） | ✅ 有效 | driver 的 cwd 就是 worktree |
| driver 是 `docker exec` 进另一个容器 | ❌ **无效** | 容器有自己的 cwd，且**容器本身就是隔离边界** |
| 不同 agent 在不同容器 | ❌ **不必要** | 两个容器挂的是不同宿主目录，本就碰不到对方 |

第二、三行是实测结论，不是推测：

- dsh 容器里 `/vol1/docker` 是**只读挂载**，写不进去
- `wake-ningxi.sh` 第 13 行硬编码 `cd /data`，`docker exec -w` 会被脚本自己覆盖
- 改 cwd 会让 dsh 的会话目录从 `sessions/--data--/` 变成 `sessions/--data-worktree-ningxi--/`，**等于让 agent 失忆**

所以：**不要为了"隔离"去改容器化 agent 的 cwd**。它已经隔离了，代价是会话重置。

## 什么时候值得用

- 同一台机器上跑多个本机 agent，共享同一个文件系统
- 想让某个 agent 的产物落在一个可预期的目录里，方便人工查看

## 查有哪些 worktree

```bash
curl -s http://127.0.0.1:8899/api/worktree
# {"worktrees":["ningwei","ningxi","ningyao","ningying","yy"]}
```
