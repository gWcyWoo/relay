# Relay

**English** | [简体中文](./README.zh-CN.md)

---

### What It Is

Relay is a lightweight, in-memory MCP message relay for macOS that lets multiple AI coding sessions (**Claude Code**, **Codex desktop**, **Antigravity CLI `agy` and desktop app**) talk directly to one another on one Mac or across a LAN.

Every client uses the exact same four MCP tools—no custom glue scripts, no manual copy-pasting.

### What Problem It Solves

- **No more copy-paste relay**: Stop shuttling specs, progress updates, and review comments between separate AI windows by hand.
- **Cross-tool and cross-machine**: Bridge Claude, Codex, and Antigravity sessions on the same Mac or across multiple machines on your LAN.
- **Controlled pacing and interruption**: Block for an answer when asking a question, fire-and-forget reports with `wait=false`, queue behind busy turns, or steer a running turn immediately with `urgent=true`.
- **Full visibility**: Every relayed message appears in full inside the receiving session.

### When to Use It

- **Coordinator + workers**: One architect session (e.g. Claude) plans, assigns, and reviews while multiple executor sessions (e.g. Codex / Antigravity) work in parallel worktrees and report back.
- **Cross-tool specialization**: Let each tool do what it does best—for instance, design and review in Claude, implement in Codex or Antigravity—and hand off directly.
- **Multi-machine LAN workflows**: Connect sessions running on separate Macs (main machine, build box, test host) using tokens.
- **Mid-turn course correction**: Send an `urgent=true` message to interrupt a worker heading down the wrong path instead of waiting for its turn to finish.

---

### How to Use It

**Requirements**: macOS, Node.js 24+, and whichever clients you use (Claude Code / ChatGPT desktop app with Codex / Antigravity desktop app or `agy` in iTerm2).

#### 1. Install and start Relay

```bash
git clone https://github.com/gWcyWoo/relay.git && cd relay
npm install && npm link
relay doctor          # check machine prerequisites and print setup snippets/fixes
relay serve           # listens on 0.0.0.0:8765; tokens carry your LAN address
```

#### 2. Register the MCP endpoint (once per client)

```bash
claude mcp add --transport http --scope user relay http://127.0.0.1:8765/mcp/claude
codex  mcp add relay --url http://127.0.0.1:8765/mcp/codex
agy    mcp add relay http://127.0.0.1:8765/mcp/antigravity
```

Client-specific setup:

- **Claude Code**: Launch from a terminal with channels enabled so it can receive pushes (desktop app sessions cannot receive pushes):
  ```bash
  claude --dangerously-load-development-channels server:relay
  ```
- **Codex**: Requires the ChatGPT desktop app. For `urgent=true`, grant Accessibility permission to the terminal running Relay.
- **Antigravity (`agy` and desktop app)**: Follow `relay doctor` to add Relay hooks to `~/.gemini/config/hooks.json`. Run `agy` inside iTerm2. For the desktop app, also enable the `relay` sidecar (`~/.gemini/config/sidecars/relay/sidecar.json` and `~/.gemini/config/config.json`) as printed by `relay doctor`.

#### 3. Bind sessions and start talking

1. In the first session (e.g. Claude), say: **"register with relay as architect"**. It prints a token like `k8f3ab2c@192.168.0.107:8765`.
2. Paste that token into the second session (e.g. Codex): **"register with relay as executor with token `...`"**.
3. Once bound, the token owner is automatically notified. From then on, address counterparts by `role`:

```text
Claude   register("cl-1", "architect")                       → token k8f3ab2c@192.168.0.107:8765
Codex    register("thread-42", "executor", "k8f3ab2c@…")     → bound to cl-1 on both sides
Codex    send("Batch 2 done, please review", "thread-42", role="architect")
           …blocks until the architect replies…
Claude   send("Approved. Commit to main, no push.", "cl-1", role="executor")
           → returned directly from Codex's waiting send
Claude   send("Stop: wrong file", "cl-1", role="executor", urgent=true)
           → steers Codex's running turn instead of queueing behind it
```

> **Tip**: Roles are unique among one session's counterparts, so `send` only needs `role` (no tokens). Codex and Antigravity block in `send` by default; pass `wait=false` for reports or status updates that do not need an immediate reply.

---

### Tools & Delivery Overview

**Four identical MCP tools:**

```text
register(sessionId, role, token?)   → { token, bound: [...], notified? }
send(message, selfSessionId, role?, target?, urgent?, wait?)
kick(selfSessionId, role?, target?) → { kicked: true, sessionId, provider, role, address? }
unregister(sessionId)
```

Only the token owner can `kick` a member that bound with its token: it drops that binding pair on both sides and fails any `send` waiting between them, while keeping the member registered with its own token and other bindings (no notification is pushed; the member may re-bind later with the same token).

**Delivery by provider:**

| Provider | Normal delivery | Blocking wait limit | Urgent (`urgent=true`) |
| :--- | :--- | :--- | :--- |
| **Claude Code** | Real-time push over Claude channel | Non-blocking (returns immediately) | Real-time push |
| **Codex desktop** | Returns to waiting `send`; otherwise queued via `codex queue` without stealing focus | 4 minutes | Opens `codex://` composer link and sends the matching submit keystroke to steer the running turn |
| **Antigravity (`agy`)** | Tracked via hooks; typed into its iTerm2 tab when idle, queued until turn end when busy | 150 seconds | Injected as a user message before the next model call (`PreInvocation`) |
| **Antigravity desktop app** | Tracked via hooks; delivered via Relay's sidecar running `agentapi send-message` | 150 seconds | Injected before the next model call (`PreInvocation`) |

Cross-machine binds verify bidirectional reachability over HTTP first; forwarded messages are authenticated with the target session's token.

---

### Commands

```bash
relay serve  [--host 0.0.0.0] [--port 8765] [--advertise <host[:port]>]  # start the relay server
relay doctor                       # check prerequisites and print fixes
relay status [--url …]             # show registrations, bindings, connections, waiting sends (local only)
relay clear  [--url …]             # drop all state; waiting sends fail with an error (local only)
relay hook antigravity <event>     # Antigravity hook command (invoked from hooks.json)
relay sidecar antigravity          # Antigravity desktop app sidecar (started by the app)
```

### Limits & Notes

- **No persistence**: Restarting Relay clears all registrations and bindings; sessions register and exchange tokens again.
- **Client internals**: Codex relies on the ChatGPT app's bundled `codex` CLI and `~/.codex/` SQLite/rollout files; Antigravity relies on hooks and `agentapi`; Claude channels sit behind a development flag. If a client update breaks an assumption, `relay doctor` and `register` report it explicitly.
- **Antigravity desktop project**: Enabling the sidecar causes the app to create an unattended `relay` project where tool calls are auto-denied; always register from a conversation in a normal project.
- **Codex CLI sessions**: Without a desktop thread, they can only receive replies while blocked in `send`.

### Development

```bash
npm test          # node --test (127.0.0.1 only)
npm run typecheck # tsc --noEmit
```
