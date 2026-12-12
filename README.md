# Relay

**[中文](#中文) / [ENGLISH](#english)**

---

## 中文

让 AI 编码会话之间互相对话。一个 Claude Code 会话可以把任务派给 Codex 桌面端的线程,收它的汇报,做复审,有急事时打断它;这些会话可以在同一台 Mac 上,也可以分布在同一局域网的多台机器上。

典型用法:一个 Claude 会话担任架构师,协调多个 Codex 线程(执行者、修复者、部署者),各自在自己的工作树里干活。架构师派活,执行者汇报,架构师复审、批准。每条消息在接收方的会话里都完整可见。

### 长什么样

```text
Claude   register("cl-1", "architect")                      → token k8f3ab2c@192.168.0.107:8765
Codex    register("thread-42", "executor", "k8f3ab2c@…")     → 与 cl-1 绑定
Codex    send("第二批完成,请复审", "thread-42", role="architect")
           …阻塞,直到架构师回复…
Claude   send("通过。提交到本地 main,不推送。", "cl-1", role="executor")
           → 作为 Codex 那次 send 的返回值送达
Claude   send("停:改错文件了", "cl-1", "codex", "executor", urgent=true)
           → 插入 Codex 正在运行的回合,而不是排在后面
```

三个 MCP 工具,所有 provider 完全一样:

```text
register(sessionId, role, token?)   → { token, bound: [...], notified? }
send(message, selfSessionId, role?, target?, urgent?, wait?)
unregister(sessionId)
```

### 快速开始

需要:macOS、Node.js 24+、Claude Code、带 Codex 的 ChatGPT 桌面应用;用 Antigravity CLI(`agy`)时还需要 iTerm2;也可以用 Antigravity 桌面应用。

```bash
git clone https://github.com/gWcyWoo/relay.git && cd relay
npm install && npm link
relay doctor          # 这台机器还缺什么,每一项附修复方法
relay serve           # http://0.0.0.0:8765;token 带的是本机局域网地址
```

每个客户端配一次端点:

```bash
claude mcp add --transport http --scope user relay http://127.0.0.1:8765/mcp/claude
codex  mcp add relay --url http://127.0.0.1:8765/mcp/codex
agy    mcp add relay http://127.0.0.1:8765/mcp/antigravity
```

Antigravity(`agy` 和桌面应用)还要装 Relay 的 hooks:`relay doctor` 会打印要写进 `~/.gemini/config/hooks.json` 的内容(PreToolUse、PostToolUse、PreInvocation、Stop 各运行一次 `relay hook antigravity <事件>`)。`agy` 和桌面应用读同一份 `mcp_config.json` 和 `hooks.json`。`agy` 要在 iTerm2 里运行。桌面应用还要装 Relay 的 sidecar:`relay doctor` 会打印 `~/.gemini/config/sidecars/relay/sidecar.json` 的内容,以及要加进 `~/.gemini/config/config.json` 的 `"sidecars": { "relay": { "enabled": true } }`;应用几秒内就会启动它。

Claude 会话要从终端启动,才能收到推送:

```bash
claude --dangerously-load-development-channels server:relay
```

然后在这个会话里说"以架构师身份注册",把它打印的 token 复制到一个 Codex 线程里:"以执行者身份注册,token 是 …"。两边就绑定了,之后各自 `send` 即可。

### 会话怎么找到彼此

会话注册后拿到一个 **token**(`secret@host:port`):它就是这个会话的地址,注册期间一直有效,断线重连也不变。把它交给另一个会话,让那个会话带着它 `register`,两者就**绑定**了,双方表里都有对方。每多一个 token 就多一条绑定,所以一个架构师可以同时绑本机的 Codex 和另外两台机器上的 Codex。绑定成功后,token 的所有者会收到一条 Relay 消息,告诉它谁绑了上来。同一个会话的对端之间 role 不能重名,重名的绑定会被拒绝(不同团队各有自己的"执行者 1"没有问题);所以 token 不出现在 `send` 里,发消息只按 role 找绑定的对方,provider 或 sessionId 只在不知道 role 时才需要。Codex 的 `send` 默认阻塞到对方回复;汇报、结果、状态更新这类不需要回复的消息传 `wait=false`,投递后立即返回,之后若有回复会作为新一轮送达。

token 指向另一台机器时,两台 Relay 之间通过 HTTP 绑定,并且先互相回连确认;任何一侧有防火墙,`register` 直接失败并写明连不上的地址。跨机器的消息带着目标会话的 token 转发,没有 token 一律拒绝。

### 消息怎么送达

- **Claude** 通过 Claude Code 的 channel 收推送,所以它的 `send` 立即返回。桌面应用里创建的会话收不到推送,请按上面的方式从终端启动。
- **Codex** 无法被推送。它的 `send` 会阻塞到回复到达并把回复返回,4 分钟没回复就返回一句说明(Codex 客户端会在 5 分钟时放弃工具调用)。Codex 空闲、已放弃等待、或已结束调用 `send` 的那个回合时,Relay 用 ChatGPT 应用自带的 `codex queue` 把消息放进线程的队列:线程空闲时应用立即开新一轮,忙时排在当前回合之后。这一步不需要窗口焦点,也不按键。
- **Antigravity(`agy`)** 也无法被推送,Relay 靠它的 hooks 跟踪会话:`register` 那次工具调用告诉 Relay 会话在哪个对话、哪个 iTerm2 标签页,之后每个事件告诉 Relay `agy` 是空闲、在调模型、还是在跑工具。它的 `send` 最多阻塞 150 秒(`agy` 在 3 分钟时放弃工具调用)。`agy` 空闲时,消息直接打进它的 iTerm2 标签页,作为新一轮;忙时消息留在 Relay,等回合结束再打进去;紧急消息在下一次模型调用前作为用户消息插入当前回合。`agy` 在跑工具时(可能开着权限对话框,回车就是批准)Relay 从不打字。不在 iTerm2 里的 `agy` 在下一次模型调用时收到消息。
- **Antigravity 桌面应用** 用同样的 hooks 跟踪会话(对话文件在 `~/.gemini/antigravity/brain/` 下的就是桌面应用的对话)。Relay 从不在应用窗口里打字:消息交给 Relay 的 sidecar,由它在应用内运行 `agentapi send-message`。对话空闲时消息开启新一轮,应用在 10 秒内没有开始这一轮,`send` 就报错;忙时应用自己把消息排到当前回合之后;紧急消息在下一次模型调用前插入当前回合。sidecar 没连上时 `send` 立即报错并给出安装方法。
- **紧急消息。** 消息到达时 Codex 正在跑回合,默认排在后面。`urgent: true` 会插入当前回合,只有输入框能做到这一点:消息通过 `codex://threads/<id>?prompt=` 深链接打开 Codex 桌面端,Relay 从 `~/.codex/config.toml` 读取应用的 follow-up 模式和 Enter 设置,从线程的 rollout 判断是否有回合在跑,然后按 Return、Cmd+Return 或 Cmd+Shift+Return 中能得到目标行为的那个组合。

### 命令

```bash
relay serve  [--host 0.0.0.0] [--port 8765] [--advertise <host[:port]>]
relay doctor                       # 各 provider 在本机的依赖项
relay status [--url …]             # 注册、绑定、连接、等待中的 send
relay clear  [--url …]             # 清空全部;等待中的 send 收到错误
relay hook antigravity <事件>      # Antigravity 的 hook 命令;Relay 不可达时按默认行为放行,并在 stderr 警告
relay sidecar antigravity          # Antigravity 桌面应用的 sidecar,由应用启动;用 agentapi 投递消息
```

`status` 和 `clear` 只在运行 Relay 的机器上可用。

### 已知限制

- 给 Codex 投递需要 ChatGPT 应用(普通消息用它自带的 `codex` CLI 排队)。紧急消息靠驱动桌面应用:需要 `codex://` 协议、给启动 Relay 的应用(通常是终端)开辅助功能权限,并且 macOS 要允许把 ChatGPT 切到前台。Codex CLI 会话只有阻塞在 `send` 里时才能收到消息。
- Relay 读取 Codex 自己的文件来判断线程状态(`~/.codex/thread_history_1.sqlite`、`state_5.sqlite`、rollout 文件),按键规则取自桌面应用的包。Codex 升级可能改变其中任何一项;`relay doctor` 和 `register` 会报告失效的项,不猜。
- `agy` 的投递基于 1.3.5 实测的 hooks 行为和 3 分钟工具超时;`agy` 升级可能改变它们。hooks 只装在工作区 `.agents/hooks.json` 里时,`relay doctor` 仍报缺失。空闲的 `agy` 若开在 iTerm2 之外,消息要等它下一次调模型才送达。
- Antigravity 桌面应用的投递基于 2.37.0 实测的 `agentapi` 和 hooks 行为。`agentapi` 对不存在的对话也返回成功,所以 Relay 以应用开始新一轮为准。sidecar 只连 `http://127.0.0.1:8765`;Relay 用别的端口时,在 `sidecar.json` 的 `args` 里加 `--url`。应用会为 sidecar 自动建一个名为 relay 的项目;这类项目无人值守,应用会不经询问直接拒绝 Relay 工具的调用,所以要在普通项目里自己开的对话中注册。
- Claude Code 的 channel 在开发标志之后,可能变化。
- 不持久化:Relay 重启后注册和绑定全部丢失,会话需要重新注册、重新交换 token。

### 开发

```bash
npm test          # node --test,只用 127.0.0.1
npm run typecheck
```

---

## ENGLISH

Let AI coding sessions talk to each other. A Claude Code session can hand work
to a Codex desktop thread, get its report back, review it, and interrupt it
when something urgent comes up; the sessions can sit on one Mac or on several
machines in the same LAN.

Typical shape: one Claude session acts as architect and coordinates several
Codex threads (executors, a fixer, a deployer), each in its own worktree. The
architect assigns, the executors report, the architect reviews and approves.
Every message is visible in the session that receives it.

### What it looks like

```text
Claude   register("cl-1", "architect")                      → token k8f3ab2c@192.168.0.107:8765
Codex    register("thread-42", "executor", "k8f3ab2c@…")     → bound to cl-1
Codex    send("Batch 2 done, please review", "thread-42", role="architect")
           …blocks until the architect answers…
Claude   send("Approved. Commit to main, no push.", "cl-1", role="executor")
           → returns from Codex's send
Claude   send("Stop: wrong file", "cl-1", "codex", "executor", urgent=true)
           → steers Codex's running turn instead of queueing behind it
```

Three MCP tools, identical for every provider:

```text
register(sessionId, role, token?)   → { token, bound: [...], notified? }
send(message, selfSessionId, role?, target?, urgent?, wait?)
unregister(sessionId)
```

### Quick start

Requirements: macOS, Node.js 24+, Claude Code, the ChatGPT desktop app with
Codex; iTerm2 for Antigravity CLI (`agy`), or the Antigravity desktop app.

```bash
git clone https://github.com/gWcyWoo/relay.git && cd relay
npm install && npm link
relay doctor          # what this machine still needs, with the fix for each item
relay serve           # http://0.0.0.0:8765; tokens carry this machine's LAN address
```

Register the endpoints once per client:

```bash
claude mcp add --transport http --scope user relay http://127.0.0.1:8765/mcp/claude
codex  mcp add relay --url http://127.0.0.1:8765/mcp/codex
agy    mcp add relay http://127.0.0.1:8765/mcp/antigravity
```

Antigravity (`agy` and the desktop app) also needs Relay's hooks: `relay
doctor` prints what to put in `~/.gemini/config/hooks.json` (PreToolUse,
PostToolUse, PreInvocation and Stop each run `relay hook antigravity <event>`).
`agy` and the app read the same `mcp_config.json` and `hooks.json`. Run `agy`
in iTerm2. The desktop app also needs Relay's sidecar: `relay doctor` prints
the content of `~/.gemini/config/sidecars/relay/sidecar.json` and the
`"sidecars": { "relay": { "enabled": true } }` setting for
`~/.gemini/config/config.json`; the app starts it within seconds.

Start the Claude session from a terminal so it can receive pushes:

```bash
claude --dangerously-load-development-channels server:relay
```

Then, in that session: "register as architect". Copy the token it prints into
a Codex thread: "register as executor with token …". They are bound; from here
on both just `send`.

### How sessions find each other

A registered session gets a **token** (`secret@host:port`): its address, valid
as long as it stays registered and unchanged across reconnects. Hand it to
another session and let that session `register` with it; the two are now
**bound**, on both sides. Each further token adds one more binding, so an
architect can be bound to a local Codex and to two Codex threads on other
machines at once. Once bound, the token's owner gets a Relay
message saying who bound to it. Roles are unique among one session's counterparts (a
binding that repeats a role the owner already has is refused; two teams may
each have their own "executor"), so tokens never appear in `send`: a bound counterpart
is addressed by role alone; provider or sessionId are only for when the role
is unknown. Codex's `send` blocks for the answer by default; a report,
result or status update that needs no answer passes `wait=false` and returns
once delivered, any later answer arriving as a new turn.

When the token points at another machine, the two Relays bind over HTTP and
call each other back first; a firewall on either side fails `register` with
the address that could not be reached. Messages between machines are forwarded
with the target's token, and only with it.

### How delivery works

- **Claude** receives pushes over the Claude Code channel, so its `send`
  returns at once. Sessions created in the desktop app cannot receive pushes;
  start them from the terminal as shown above.
- **Codex** cannot be pushed to. Its `send` blocks until the reply arrives and
  returns it, giving up after 4 minutes with a note (the Codex client abandons
  a tool call at 5). When Codex is idle, gave up waiting, or ended the turn
  that called `send`, Relay puts the message in the thread's queue with the
  `codex queue` command inside the ChatGPT app: the app starts it at once when
  the thread is idle, or after the running turn. This needs no window focus and
  no keystroke.
- **Antigravity (`agy`)** cannot be pushed to either; Relay follows it through
  its hooks. The `register` tool call tells Relay the session's conversation
  and iTerm2 tab, and every event tells it whether `agy` is idle, calling the
  model, or running a tool. Its `send` blocks for at most 150 seconds (`agy`
  abandons a tool call at 3 minutes). An idle `agy` gets the message typed
  into its iTerm2 tab as a new turn; a busy one gets it typed when the turn
  ends; an urgent message goes into the running turn as a user message before
  the next model call. Relay never types while `agy` runs a tool (a
  permission dialog may be open, and Return approves it). An `agy` outside
  iTerm2 gets the message at its next model call.
- **The Antigravity desktop app** is followed through the same hooks (a
  conversation whose files are under `~/.gemini/antigravity/brain/` is an app
  conversation). Relay never types into the app window: it hands the message
  to its sidecar, which runs `agentapi send-message` inside the app. An idle
  conversation gets the message as a new turn, and `send` fails if the app
  does not start that turn within 10 seconds; a busy one gets it queued by the
  app after the running turn; an urgent message goes into the running turn
  before the next model call. Without a connected sidecar, `send` fails at
  once and says how to install it.
- **Urgent messages.** A message that reaches a running Codex turn normally
  waits behind it. `urgent: true` steers the running turn instead, which only
  the composer can do: the message is opened through a
  `codex://threads/<id>?prompt=` link, and Relay reads
  the app's follow-up mode and Enter setting from `~/.codex/config.toml`,
  checks the thread's rollout for an open turn, and presses Return,
  Cmd+Return or Cmd+Shift+Return, whichever the app maps to the wanted
  behavior for that one message.

### Commands

```bash
relay serve  [--host 0.0.0.0] [--port 8765] [--advertise <host[:port]>]
relay doctor                       # each provider's requirements on this machine
relay status [--url …]             # registrations, bindings, connections, waiting sends
relay clear  [--url …]             # drop everything; waiting sends get an error
relay hook antigravity <event>     # Antigravity's hook command; if Relay is down, the default and a warning
relay sidecar antigravity          # the Antigravity app's sidecar, started by the app; delivers with agentapi
```

`status` and `clear` answer only from the machine Relay runs on.

### Known limits

- Codex delivery needs the ChatGPT app (normal messages are queued with the
  `codex` CLI inside it). Urgent messages drive the desktop app: they need the
  `codex://` scheme, Accessibility permission for the app that launched Relay
  (Terminal, usually), and macOS must let ChatGPT come to the front. Codex CLI sessions can only receive while they
  are blocked in `send`.
- Relay reads Codex's own files to know a thread's state
  (`~/.codex/thread_history_1.sqlite`, `state_5.sqlite`, rollout files) and
  the key handling was taken from the desktop app's bundle. A Codex update
  can change any of these; `relay doctor` and `register` report what no
  longer works instead of guessing.
- `agy` delivery rests on hook behavior and the 3-minute tool timeout as
  tested on 1.3.5; an `agy` update can change them. Hooks installed only in a
  workspace `.agents/hooks.json` still show as missing in `relay doctor`. An
  idle `agy` outside iTerm2 gets a message only at its next model call.
- Antigravity desktop app delivery rests on `agentapi` and hook behavior as
  tested on 2.37.0. `agentapi` reports success even for a conversation that
  does not exist, so Relay waits for the app to start a turn. The sidecar
  connects to `http://127.0.0.1:8765` only; if Relay uses another port, add
  `--url` to the `args` in `sidecar.json`. The app makes a project named relay
  for the sidecar; such a project runs unattended, and the app denies Relay's
  tools there without asking, so register from a conversation you start in a
  normal project.
- Claude Code's channel support is behind a development flag and may change.
- No persistence: restarting Relay drops registrations and bindings; sessions
  register again and exchange tokens again.

### Development

```bash
npm test          # node --test, no network beyond 127.0.0.1
npm run typecheck
```
