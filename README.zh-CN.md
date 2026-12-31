# Relay

[English](./README.md) | **简体中文**

---

### 这是什么

Relay 是一个运行在 macOS 上的轻量级 MCP 消息中继，让多个 AI 编码会话（**Claude Code**、**Codex 桌面端**、**Antigravity CLI `agy` 与桌面应用**）在本机或同一局域网内直接对话。

所有客户端共用相同的四个 MCP 工具，不需要手写胶水脚本，也不需要中间人手动传话。

### 解决什么问题

- **消除跨窗口复制粘贴**：不再需要在多个 AI 会话之间来回搬运需求、进度汇报和代码评审意见。
- **打通不同工具与多台机器**：Claude、Codex、Antigravity 可以互相通信，且不限于同一台 Mac，同一局域网内任意机器均可直连。
- **按需控制节奏与打断**：支持提问后等待回复、只发汇报不阻塞（`wait=false`）、忙时排队，以及发现方向错了时用紧急消息直接插队纠偏（`urgent=true`）。
- **过程完全透明**：每条消息都会完整显示在接收方会话中，方便你随时介入和追溯。

### 什么时候使用

- **主从多 Agent 协作**：一个架构师会话负责拆解任务、复审和把关，多个执行者会话在各自 worktree 中并行开发并汇报。
- **跨工具优势互补**：例如用 Claude 做架构设计与 Code Review，把具体实现交给 Codex 或 Antigravity，彼此直接交接。
- **局域网多机协同**：主力机与构建机/测试机上的会话通过 token 绑定，直接派发任务和回传结果。
- **长任务中途纠偏**：执行者正在跑一个耗时回合时，发一条 `urgent=true` 消息立即插入当前回合，不必等它跑完才发现改错了。

---

### 如何使用

**环境要求**：macOS、Node.js 24+，以及你要接入的客户端（Claude Code / 带 Codex 的 ChatGPT 桌面端 / Antigravity 桌面端或运行在 iTerm2 中的 `agy`）。

#### 1. 安装并启动 Relay

```bash
git clone https://github.com/gWcyWoo/relay.git && cd relay
npm install && npm link
relay doctor          # 检查本机依赖并打印缺失项的配置片段与修复方法
relay serve           # 默认监听 0.0.0.0:8765，token 自动带上本机局域网地址
```

#### 2. 配置客户端（每个客户端只需一次）

添加 MCP 端点：

```bash
claude mcp add --transport http --scope user relay http://127.0.0.1:8765/mcp/claude
codex  mcp add relay --url http://127.0.0.1:8765/mcp/codex
agy    mcp add relay http://127.0.0.1:8765/mcp/antigravity
```

不同客户端的额外准备：

- **Claude Code**：从终端带 channel 标志启动才能收到推送（桌面应用创建的会话收不到推送）：
  ```bash
  claude --dangerously-load-development-channels server:relay
  ```
- **Codex**：需要安装 ChatGPT 桌面端；若使用紧急插队（`urgent=true`），需给启动 Relay 的终端授予 macOS 辅助功能权限。
- **Antigravity（`agy` 与桌面端）**：按 `relay doctor` 的输出配置 `~/.gemini/config/hooks.json`；`agy` 需在 iTerm2 中运行；桌面端还需按 `relay doctor` 的输出启用 `relay` sidecar（`~/.gemini/config/sidecars/relay/sidecar.json` 与 `~/.gemini/config/config.json`）。

#### 3. 绑定会话并开始对话

1. 在第一个会话（如 Claude）里说：**「以 architect 身份注册到 relay」**，它会返回一个 token（形如 `k8f3ab2c@192.168.0.107:8765`）。
2. 把这个 token 复制到第二个会话（如 Codex），说：**「以 executor 身份注册到 relay，token 是 `...`」**。
3. 绑定完成后，token 持有者会自动收到一条通知；此后双方只需按 `role` 互发消息：

```text
Claude   register("cl-1", "architect")                       → token k8f3ab2c@192.168.0.107:8765
Codex    register("thread-42", "executor", "k8f3ab2c@…")     → 与 cl-1 双向绑定
Codex    send("第二批完成，请复审", "thread-42", role="architect")
           …阻塞等待，直到架构师回复…
Claude   send("通过，提交到本地 main，不推送。", "cl-1", role="executor")
           → 直接作为 Codex 上述 send 的返回值送达
Claude   send("停：改错文件了", "cl-1", role="executor", urgent=true)
           → 插入 Codex 正在运行的回合，而不是排在后面
```

> **提示**：同一会话绑定的对端中 `role` 不能重名，所以发消息时只需指定 `role`（不需要再传 token）。Codex 和 Antigravity 的 `send` 默认阻塞等回复；如果只是发汇报或状态更新，传 `wait=false` 投递后即返回。

---

### 核心工具与投递方式

**四个统一 MCP 工具：**

```text
register(sessionId, role, token?)   → { token, bound: [...], notified? }
send(message, selfSessionId, role?, target?, urgent?, wait?)
kick(selfSessionId, role?, target?) → { kicked: true, sessionId, provider, role, address? }
unregister(sessionId)
```

仅 token 持有者（主会话）可以 `kick` 用自己 token 绑进来的成员：只解除这一对双方绑定并让双方之间等待中的 `send` 立即失败，保留成员自身的注册、token 和其他绑定，不额外推送通知（成员之后仍可持原 token 重新绑定）。

**各客户端投递机制：**

| 客户端 | 接收方式 | 阻塞等待上限 | 紧急消息（`urgent=true`） |
| :--- | :--- | :--- | :--- |
| **Claude Code** | 通过 Claude channel 实时推送 | 不阻塞，立即返回 | 实时推送 |
| **Codex 桌面端** | 阻塞返回；空闲/忙时通过 `codex queue` 静默入队唤醒（不抢焦点） | 4 分钟 | 通过 `codex://` 深链接打开输入框并按匹配快捷键插入当前回合 |
| **Antigravity (`agy`)** | 依赖 hooks 跟踪状态；空闲时写入 iTerm2 标签页，忙时等回合结束写入 | 150 秒 | 在下一次模型调用前（`PreInvocation`）作为用户消息注入当前回合 |
| **Antigravity 桌面端** | 依赖 hooks 跟踪状态；通过 sidecar 调用 `agentapi send-message` 投递 | 150 秒 | 在下一次模型调用前注入当前回合 |

跨机绑定时，两台 Relay 会先通过 HTTP 互相回连确认连通性；跨机消息始终携带目标会话 token 鉴权。

---

### 常用命令

```bash
relay serve  [--host 0.0.0.0] [--port 8765] [--advertise <host[:port]>]  # 启动中继服务
relay doctor                       # 检查本机各客户端依赖与配置
relay status [--url …]             # 查看当前注册、绑定、连接与等待中的 send（仅本机）
relay clear  [--url …]             # 清空所有状态，等待中的 send 会收到错误（仅本机）
relay hook antigravity <事件>      # Antigravity hook 转发入口（由 hooks.json 调用）
relay sidecar antigravity          # Antigravity 桌面端 sidecar（由应用自动拉起）
```

### 注意事项与限制

- **纯内存状态**：重启 Relay 后注册与绑定全部清空，需重新注册并交换 token。
- **依赖客户端内部机制**：Codex 依赖 ChatGPT 桌面端内置 `codex` CLI 及 `~/.codex/` 下的 sqlite/rollout 文件；Antigravity 依赖 hooks 与 `agentapi`；Claude channel 处于开发标志之后。客户端升级若导致行为变化，`relay doctor` 和 `register` 会明确报错。
- **Antigravity 桌面端项目**：启用 sidecar 后应用会自动创建一个无人值守的 `relay` 项目，在其中调用工具会被自动拒绝；请在普通项目中打开对话再注册。
- **Codex CLI 会话**：无桌面端线程，仅在阻塞于 `send` 期间可收到回复。

### 开发

```bash
npm test          # node --test（仅使用 127.0.0.1）
npm run typecheck # tsc --noEmit
```
