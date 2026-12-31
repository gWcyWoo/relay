import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  antigravityConfigPath,
  antigravityHooksPath,
  antigravityHooksSnippet,
  antigravityMcpConfigPath,
  antigravitySidecarPath,
  antigravitySidecarSnippet,
  checkSetup,
  macDesktop,
  startupSetupFailures,
} from "../src/connections.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { STALE_WAIT_NOTE } from "../src/relay-state.ts";
import { startBridgeHttpServer, type BridgeHttpServer, type BridgeHttpServerOptions } from "../src/http-bridge-server.ts";

// Payload shapes as Antigravity CLI 1.3.5 sends them to hooks (seen live on 2026-10-15).
const TERMINAL = "w1t0p0:5288A3C2-0CFF-4C97-BEA3-701415058A00";
const TERMINAL_UUID = "5288A3C2-0CFF-4C97-BEA3-701415058A00";

const base = (conversationId = "conv-1") => ({
  conversationId,
  workspacePaths: ["/work"],
  transcriptPath: `/brain/${conversationId}/transcript_full.jsonl`,
  artifactDirectoryPath: `/brain/${conversationId}`,
  modelName: "gemini-3.8-flash-high",
});
const invocation = (conversationId?: string) => ({ ...base(conversationId), invocationNum: 0, initialNumSteps: 1 });
const stop = (fullyIdle = true, conversationId?: string) => ({
  ...base(conversationId),
  executionNum: 0,
  terminationReason: "NO_TOOL_CALL",
  error: "",
  fullyIdle,
});
const mcpCall = (toolName: string, args: Record<string, unknown>, conversationId?: string) => ({
  ...base(conversationId),
  stepIdx: 2,
  toolCall: { name: "call_mcp_tool", args: { ServerName: "relay", ToolName: toolName, Arguments: args } },
});

type Write = { id: string; text: string };

/** Host driver for tests: records iTerm2 writes; `onWrite` lets a test play agy's reaction. */
function recordingDesktop(onWrite: (write: Write) => Promise<void> = async () => {}) {
  const writes: Write[] = [];
  return {
    writes,
    desktop: {
      async open() {},
      async submit() {},
      async appInstalled() { return true; },
      async canSendKeystrokes() { return true; },
      async codexTurnEnded() { return false; },
      async codexFollowUpMode() { return "queue" as const; },
      async codexComposerEnterBehavior() { return "enter" as const; },
      async codexTurnRunning() { return false; },
      async codexAccepted() { return true; },
      async codexQueue() {},
      async itermWrite(id: string, text: string) {
        const write = { id, text };
        writes.push(write);
        await onWrite(write);
      },
      async canControlIterm() { return true; },
      async antigravityHooksMissing() { return []; },
      async antigravityUsesRelay() { return true; },
      async antigravitySidecarEnabled() { return true; },
    },
  };
}

function startBridge(options: Partial<BridgeHttpServerOptions>) {
  return startBridgeHttpServer({ host: "127.0.0.1", port: 0, advertise: "127.0.0.1", ...options });
}

async function connect(bridge: BridgeHttpServer, provider: string) {
  const client = new Client({ name: provider, version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`/mcp/${provider}`, bridge.url)));
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text: string }>)[0].text;
}

async function register(client: Client, sessionId: string, role: string, token?: string) {
  const result = await client.callTool({
    name: "register",
    arguments: { sessionId, role, ...(token === undefined ? {} : { token }) },
  });
  if (result.isError) throw new Error(`register failed: ${textOf(result)}`);
  return JSON.parse(textOf(result)) as { token: string };
}

/** What `relay hook antigravity <event>` posts; returns the JSON agy reads from the hook's stdout. */
/** `terminal` is ITERM_SESSION_ID; null when agy runs outside iTerm2. */
async function hook(bridge: BridgeHttpServer, event: string, payload: object, terminal: string | null = TERMINAL) {
  const response = await fetch(new URL("/hooks/antigravity", bridge.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event, payload, ...(terminal === null ? {} : { terminal }) }),
  });
  assert.equal(response.status, 200, `hook ${event} answered ${response.status}`);
  return response.json();
}

const header = '[Relay] from claude (role "architect"). Reply with send(role="architect").';

test("a message to an idle antigravity session is typed into its iTerm2 tab, found through the register hook", async () => {
  let bridge!: BridgeHttpServer;
  // agy takes typed input as a new turn, which starts with a model call.
  const { writes, desktop } = recordingDesktop(async () => {
    await hook(bridge, "PreInvocation", invocation());
  });
  bridge = await startBridge({ desktop });
  const claude = await connect(bridge, "claude");
  const agy = await connect(bridge, "antigravity");
  try {
    const cl = await register(claude, "cl-1", "architect");
    assert.deepEqual(await hook(bridge, "PreToolUse", mcpCall("register", { sessionId: "agy-1", role: "executor", token: cl.token })), {
      decision: "allow",
    });
    await register(agy, "agy-1", "executor", cl.token);
    await hook(bridge, "PostToolUse", mcpCall("register", { sessionId: "agy-1", role: "executor", token: cl.token }));
    assert.deepEqual(await hook(bridge, "Stop", stop()), { decision: "stop" });

    const result = await claude.callTool({
      name: "send",
      arguments: { message: "please review batch 2", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\nplease review batch 2` }]);
  } finally {
    await Promise.allSettled([claude.close(), agy.close()]);
    await bridge.close();
  }
});

test("a message to an agy session the hooks never linked fails visibly and names the missing hooks", async () => {
  const { writes, desktop } = recordingDesktop();
  const bridge = await startBridge({ desktop });
  const claude = await connect(bridge, "claude");
  const agy = await connect(bridge, "antigravity");
  try {
    const cl = await register(claude, "cl-1", "architect");
    await register(agy, "agy-1", "executor", cl.token);
    const result = await claude.callTool({
      name: "send",
      arguments: { message: "please review batch 2", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /agy-1/);
    assert.match(textOf(result), /relay hook antigravity/);
    assert.deepEqual(writes, []);
  } finally {
    await Promise.allSettled([claude.close(), agy.close()]);
    await bridge.close();
  }
});

/** A linked agy session: claude "cl-1" (architect) and agy "agy-1" (executor) in conversation conv-1. */
async function linkedPair(options: Partial<BridgeHttpServerOptions>, terminal: string | null = TERMINAL) {
  const bridge = await startBridge(options);
  const claude = await connect(bridge, "claude");
  const agy = await connect(bridge, "antigravity");
  const cl = await register(claude, "cl-1", "architect");
  const call = mcpCall("register", { sessionId: "agy-1", role: "executor", token: cl.token });
  await hook(bridge, "PreToolUse", call, terminal);
  await register(agy, "agy-1", "executor", cl.token);
  await hook(bridge, "PostToolUse", call, terminal);
  const send = (message: string, extra: object = {}) =>
    claude.callTool({ name: "send", arguments: { message, selfSessionId: "cl-1", role: "executor", ...extra } });
  return {
    bridge,
    claude,
    agy,
    send,
    async close() {
      await Promise.allSettled([claude.close(), agy.close()]);
      await bridge.close();
    },
  };
}

/** Resolves once `writes` has `count` entries, or fails after a second. */
async function writesReach(writes: Write[], count: number): Promise<void> {
  const deadline = Date.now() + 1000;
  while (writes.length < count) {
    if (Date.now() > deadline) throw new Error(`expected ${count} iTerm2 writes, saw ${writes.length}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a normal message to a busy agy session waits in Relay and is typed once agy stops", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 200 });
  try {
    await hook(pair.bridge, "PreInvocation", invocation());
    const result = await pair.send("please review batch 2");
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(JSON.parse(textOf(result)), { sent: true });

    assert.deepEqual(await hook(pair.bridge, "PreInvocation", invocation()), {});
    assert.deepEqual(writes, []);

    assert.deepEqual(await hook(pair.bridge, "Stop", stop()), { decision: "stop" });
    await writesReach(writes, 1);
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\nplease review batch 2` }]);
  } finally {
    await pair.close();
  }
});

test("an urgent message to a busy agy session goes in at its next model call, once, and is never typed", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 200 });
  try {
    await hook(pair.bridge, "PreInvocation", invocation());
    const result = await pair.send("stop: wrong file", { urgent: true });
    assert.equal(result.isError, undefined, textOf(result));

    assert.deepEqual(await hook(pair.bridge, "PreInvocation", invocation()), {
      injectSteps: [{ userMessage: `${header}\n\nstop: wrong file` }],
    });
    assert.deepEqual(await hook(pair.bridge, "PreInvocation", invocation()), {});
    assert.deepEqual(await hook(pair.bridge, "Stop", stop()), { decision: "stop" });
    // The Stop answer is out; anything Relay would type after it starts on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("while agy runs a tool (a permission dialog may be open) nothing is typed; urgent goes in at the next model call, normal after stop", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 200 });
  const command = { ...base(), stepIdx: 3, toolCall: { name: "run_command", args: { CommandLine: "npm test" } } };
  try {
    await hook(pair.bridge, "PreInvocation", invocation());
    assert.deepEqual(await hook(pair.bridge, "PreToolUse", command), { decision: "allow" });
    assert.equal((await pair.send("batch 3 is next")).isError, undefined);
    assert.equal((await pair.send("stop: wrong file", { urgent: true })).isError, undefined);
    assert.deepEqual(writes, []);

    await hook(pair.bridge, "PostToolUse", command);
    assert.deepEqual(await hook(pair.bridge, "PreInvocation", invocation()), {
      injectSteps: [{ userMessage: `${header}\n\nstop: wrong file` }],
    });
    assert.deepEqual(writes, []);
    await hook(pair.bridge, "Stop", stop());
    await writesReach(writes, 1);
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\nbatch 3 is next` }]);
  } finally {
    await pair.close();
  }
});

test("typed text agy did not take as a turn within the window fails visibly instead of reporting sent", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 100 });
  try {
    await hook(pair.bridge, "Stop", stop());
    const result = await pair.send("please review batch 2");
    assert.equal(result.isError, true);
    assert.match(textOf(result), /agy-1 did not start a turn within 0\.1 s/);
    assert.equal(writes.length, 1);
  } finally {
    await pair.close();
  }
});

test("an agy session outside iTerm2 gets the message at its next model call, and nothing is typed", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 100 }, null);
  try {
    await hook(pair.bridge, "Stop", stop(), null);
    const result = await pair.send("please review batch 2");
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(JSON.parse(textOf(result)), { sent: true });

    assert.deepEqual(await hook(pair.bridge, "PreInvocation", invocation(), null), {
      injectSteps: [{ userMessage: `${header}\n\nplease review batch 2` }],
    });
    assert.deepEqual(await hook(pair.bridge, "PreInvocation", invocation(), null), {});
    await hook(pair.bridge, "Stop", stop(), null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("a stop while agy is not fully idle types nothing; the message is typed at the stop that leaves agy fully idle", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 100 });
  try {
    await hook(pair.bridge, "PreInvocation", invocation());
    assert.equal((await pair.send("batch 3 is next")).isError, undefined);

    assert.deepEqual(await hook(pair.bridge, "Stop", stop(false)), { decision: "stop" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(writes, []);

    await hook(pair.bridge, "PreInvocation", invocation());
    await hook(pair.bridge, "Stop", stop(true));
    await writesReach(writes, 1);
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\nbatch 3 is next` }]);
  } finally {
    await pair.close();
  }
});

test("an agy session blocked in send gets the reply as the send's return value, and nothing is typed", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 100 });
  const call = mcpCall("send", { message: "batch 2 done; review?", selfSessionId: "agy-1", role: "architect" });
  try {
    await hook(pair.bridge, "PreInvocation", invocation());
    await hook(pair.bridge, "PreToolUse", call);
    const blocked = pair.agy.callTool({ name: "send", arguments: call.toolCall.args.Arguments });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const reply = await pair.claude.callTool({
      name: "send",
      arguments: { message: "approved, go on", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(reply.isError, undefined, textOf(reply));
    assert.equal(textOf(await blocked), "approved, go on");
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("a reply after agy gave up on its blocked send is typed as a new turn, and the dead call gets the stale note", async () => {
  let bridge!: BridgeHttpServer;
  const { writes, desktop } = recordingDesktop(async () => {
    await hook(bridge, "PreInvocation", invocation());
  });
  const pair = await linkedPair({ desktop, acceptWindowMs: 100 });
  bridge = pair.bridge;
  const call = mcpCall("send", { message: "batch 2 done; review?", selfSessionId: "agy-1", role: "architect" });
  try {
    await hook(bridge, "PreInvocation", invocation());
    await hook(bridge, "PreToolUse", call);
    const blocked = pair.agy.callTool({ name: "send", arguments: call.toolCall.args.Arguments });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // agy's MCP client abandons the call (3 min in agy 1.3.5) and the turn ends.
    await hook(bridge, "PostToolUse", call);
    await hook(bridge, "PreInvocation", invocation());
    await hook(bridge, "Stop", stop());

    const reply = await pair.claude.callTool({
      name: "send",
      arguments: { message: "approved, go on", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(reply.isError, undefined, textOf(reply));
    assert.equal(textOf(await blocked), STALE_WAIT_NOTE);
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\napproved, go on` }]);
  } finally {
    await pair.close();
  }
});

test("a reply after agy gave up on its send but before its turn ended waits in Relay and is typed after stop", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedPair({ desktop, acceptWindowMs: 100 });
  const call = mcpCall("send", { message: "batch 2 done; review?", selfSessionId: "agy-1", role: "architect" });
  try {
    await hook(pair.bridge, "PreInvocation", invocation());
    await hook(pair.bridge, "PreToolUse", call);
    const blocked = pair.agy.callTool({ name: "send", arguments: call.toolCall.args.Arguments });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await hook(pair.bridge, "PostToolUse", call);
    await hook(pair.bridge, "PreInvocation", invocation());

    const reply = await pair.claude.callTool({
      name: "send",
      arguments: { message: "approved, go on", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(reply.isError, undefined, textOf(reply));
    assert.equal(textOf(await blocked), STALE_WAIT_NOTE);
    assert.deepEqual(writes, []);

    await hook(pair.bridge, "Stop", stop());
    await writesReach(writes, 1);
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\napproved, go on` }]);
  } finally {
    await pair.close();
  }
});

/** Run `relay hook antigravity <event>` the way agy runs a hook command: payload on stdin, JSON answer on stdout. */
function runHookCli(event: string, payload: object, url: string, env: Record<string, string> = { ITERM_SESSION_ID: TERMINAL }) {
  const child = spawn(process.execPath, ["--experimental-strip-types", path.resolve("src/cli.ts"), "hook", "antigravity", event, "--url", url], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(JSON.stringify(payload));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

/** The hook's stdout as JSON, or the raw text when it is not JSON (so an assertion shows it). */
function answerOf(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return stdout;
  }
}

test("the hook command posts agy's payload and iTerm2 session to Relay and prints Relay's answer", async () => {
  let bridge!: BridgeHttpServer;
  const { writes, desktop } = recordingDesktop(async () => {
    await hook(bridge, "PreInvocation", invocation());
  });
  bridge = await startBridge({ desktop });
  const claude = await connect(bridge, "claude");
  const agy = await connect(bridge, "antigravity");
  try {
    const cl = await register(claude, "cl-1", "architect");
    const call = mcpCall("register", { sessionId: "agy-1", role: "executor", token: cl.token });
    const pre = await runHookCli("PreToolUse", call, bridge.url.toString());
    assert.deepEqual({ code: pre.code, answer: answerOf(pre.stdout), stderr: pre.stderr }, { code: 0, answer: { decision: "allow" }, stderr: "" });
    await register(agy, "agy-1", "executor", cl.token);
    const stopped = await runHookCli("Stop", stop(), bridge.url.toString());
    assert.deepEqual({ code: stopped.code, answer: answerOf(stopped.stdout) }, { code: 0, answer: { decision: "stop" } });

    const result = await claude.callTool({
      name: "send",
      arguments: { message: "please review batch 2", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(writes, [{ id: TERMINAL_UUID, text: `${header}\n\nplease review batch 2` }]);
  } finally {
    await Promise.allSettled([claude.close(), agy.close()]);
    await bridge.close();
  }
});

test("when Relay is down the hook command prints agy's own default, warns on stderr, and exits 0 so agy goes on", async () => {
  const gone = await startBridge({ desktop: recordingDesktop().desktop });
  const url = gone.url.toString();
  await gone.close();
  for (const [event, payload, answer] of [
    ["PreToolUse", mcpCall("register", { sessionId: "agy-1", role: "executor" }), { decision: "allow" }],
    ["Stop", stop(), { decision: "stop" }],
    ["PreInvocation", invocation(), {}],
  ] as const) {
    const run = await runHookCli(event, payload, url);
    assert.deepEqual({ code: run.code, answer: answerOf(run.stdout) }, { code: 0, answer }, event);
    assert.match(run.stderr, new RegExp(`relay hook antigravity ${event}: .*agy continues without Relay`));
  }
});

test("relay doctor checks the App sidecar, agy's iTerm2 and the hooks; each fix names the files and the exact content", async () => {
  const { desktop } = recordingDesktop();
  const ready = await checkSetup("antigravity", desktop);
  assert.deepEqual(ready.map((c) => [c.name, c.ok]), [
    ["Relay sidecar enabled in the Antigravity App", true],
    ["iTerm2 installed", true],
    ["iTerm2 controllable by Relay (Automation permission)", true],
    ["Relay hooks installed for Antigravity (agy and the App)", true],
  ]);

  const broken = await checkSetup("antigravity", {
    ...desktop,
    async appInstalled(name: string) { return name !== "iTerm"; },
    async canControlIterm() { return false; },
    async antigravityHooksMissing() { return ["PreInvocation", "Stop"]; },
    async antigravitySidecarEnabled() { return false; },
  });
  assert.deepEqual(broken.map((c) => c.ok), [false, false, false, false]);
  const hooks = broken[3].fix;
  assert.ok(hooks.includes(antigravityHooksPath()), hooks);
  // The App does not load the shell profile, so hooks run this node and this Relay by absolute path.
  const hookSnippet = JSON.parse(antigravityHooksSnippet(["PreInvocation", "Stop"]));
  const expectedPrefix = `${process.execPath} ${path.resolve("bin/relay.js")}`;
  assert.equal(hookSnippet.relay.PreInvocation[0].command, `${expectedPrefix} hook antigravity PreInvocation`);
  assert.equal(hookSnippet.relay.Stop[0].command, `${expectedPrefix} hook antigravity Stop`);
  assert.ok(hooks.includes(hookSnippet.relay.PreInvocation[0].command), hooks);
  assert.ok(hooks.includes(hookSnippet.relay.Stop[0].command), hooks);
  assert.ok(!hooks.includes("hook antigravity PreToolUse"), hooks);
  // The App does not load the shell profile, so the sidecar runs this node and this Relay by absolute path.
  const sidecar = broken[0].fix;
  assert.ok(sidecar.includes(antigravitySidecarPath()), sidecar);
  assert.ok(sidecar.includes(antigravityConfigPath()), sidecar);
  assert.ok(sidecar.includes('"sidecars": { "relay": { "enabled": true } }'), sidecar);
  const snippet = JSON.parse(antigravitySidecarSnippet());
  assert.equal(snippet.command, process.execPath);
  assert.deepEqual(snippet.args, [path.resolve("bin/relay.js"), "sidecar", "antigravity"]);

  // Without the App, its sidecar is not needed: the check cannot fail.
  const noApp = await checkSetup("antigravity", { ...desktop, async appInstalled(name: string) { return name !== "Antigravity"; } });
  assert.equal(noApp[0].ok, null);
});

test("the sidecar check reads the App's sidecar.json and config.json: the doctor's content satisfies it, a disabled sidecar does not", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = mkdtempSync(path.join(tmpdir(), "relay-app-"));
  try {
    assert.equal(await macDesktop.antigravitySidecarEnabled(), false);
    mkdirSync(path.dirname(antigravitySidecarPath()), { recursive: true });
    writeFileSync(antigravitySidecarPath(), antigravitySidecarSnippet());
    writeFileSync(antigravityConfigPath(), JSON.stringify({ sidecars: { relay: { enabled: false } } }));
    assert.equal(await macDesktop.antigravitySidecarEnabled(), false);
    writeFileSync(antigravityConfigPath(), JSON.stringify({ plugins: {}, sidecars: { other: { enabled: true }, relay: { enabled: true } } }));
    assert.equal(await macDesktop.antigravitySidecarEnabled(), true);
  } finally {
    rmSync(process.env.HOME, { recursive: true, force: true });
    process.env.HOME = savedHome;
  }
});

test("the hooks check reads agy's hooks.json: the doctor's snippet satisfies it, a disabled definition does not", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = mkdtempSync(path.join(tmpdir(), "relay-agy-"));
  try {
    assert.deepEqual(await macDesktop.antigravityHooksMissing(), ["PreToolUse", "PostToolUse", "PreInvocation", "Stop"]);

    mkdirSync(path.dirname(antigravityHooksPath()), { recursive: true });
    writeFileSync(antigravityHooksPath(), antigravityHooksSnippet(["PreToolUse", "PostToolUse", "PreInvocation", "Stop"]));
    assert.deepEqual(await macDesktop.antigravityHooksMissing(), []);

    const relay = JSON.parse(antigravityHooksSnippet(["PreToolUse", "PostToolUse", "Stop"])).relay;
    const off = JSON.parse(antigravityHooksSnippet(["PreInvocation"])).relay;
    writeFileSync(antigravityHooksPath(), JSON.stringify({ relay, other: { enabled: false, ...off } }));
    assert.deepEqual(await macDesktop.antigravityHooksMissing(), ["PreInvocation"]);

    // Commands that rely on PATH (bare `relay`, bare `node`, or `relay` shebang) fail in the App's minimal PATH.
    writeFileSync(
      antigravityHooksPath(),
      JSON.stringify({
        relay: {
          PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: "relay hook antigravity PreToolUse", timeout: 10 }] }],
          PostToolUse: [{ matcher: "", hooks: [{ type: "command", command: `node ${path.resolve("bin/relay.js")} hook antigravity PostToolUse`, timeout: 10 }] }],
          PreInvocation: [{ type: "command", command: "/Users/someone/.nvm/versions/node/v24.12.0/bin/relay hook antigravity PreInvocation", timeout: 10 }],
          Stop: [{ type: "command", command: "'/opt/My Node/bin/node' '/opt/My Relay/bin/relay.js' hook antigravity Stop", timeout: 10 }],
        },
      }),
    );
    assert.deepEqual(await macDesktop.antigravityHooksMissing(), ["PreToolUse", "PostToolUse", "PreInvocation"]);
  } finally {
    rmSync(process.env.HOME, { recursive: true, force: true });
    process.env.HOME = savedHome;
  }
});

test("the hooks snippet command runs under the App's minimal PATH without nvm and links the conversation", async () => {
  const { writes, desktop } = recordingDesktop();
  const bridge = await startBridge({ desktop });
  const owner = await connect(bridge, "claude");
  const app = await connect(bridge, "antigravity");
  try {
    const ow = await register(owner, "cl-1", "architect");
    const command = JSON.parse(antigravityHooksSnippet(["PreToolUse"])).relay.PreToolUse[0].hooks[0].command as string;
    const payload = JSON.stringify(
      mcpCall("register", { sessionId: "agy-minpath", role: "executor", token: ow.token }),
    );
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("/bin/sh", ["-c", `${command} --url ${bridge.url.toString()}`], {
        env: { HOME: process.env.HOME ?? "", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(payload);
    });
    assert.deepEqual(
      { code: result.code, answer: answerOf(result.stdout), stderr: result.stderr },
      { code: 0, answer: { decision: "allow" }, stderr: "" },
    );
    await register(app, "agy-minpath", "executor", ow.token);
    const sent = await owner.callTool({
      name: "send",
      arguments: { message: "hello minimal PATH", selfSessionId: "cl-1", role: "executor" },
    });
    assert.equal(sent.isError, undefined, textOf(sent));
    assert.equal(writes.length, 0);
  } finally {
    await Promise.allSettled([owner.close(), app.close()]);
    await bridge.close();
  }
});

test("startup reports agy setup failures only when agy's mcp_config.json points at Relay", async () => {
  const savedHome = process.env.HOME;
  process.env.HOME = mkdtempSync(path.join(tmpdir(), "relay-agy-"));
  const desktop = {
    ...recordingDesktop().desktop,
    async antigravityHooksMissing() { return ["Stop"]; },
    antigravityUsesRelay: () => macDesktop.antigravityUsesRelay(),
  };
  const agyFailures = async () =>
    (await startupSetupFailures(desktop)).find((r) => r.provider === "antigravity")?.failed.map((c) => c.name);
  try {
    assert.equal(await agyFailures(), undefined, "no mcp_config.json");

    mkdirSync(path.dirname(antigravityMcpConfigPath()), { recursive: true });
    writeFileSync(antigravityMcpConfigPath(), "");
    assert.equal(await agyFailures(), undefined, "empty mcp_config.json");

    writeFileSync(antigravityMcpConfigPath(), JSON.stringify({ mcpServers: { fs: { serverUrl: "http://127.0.0.1:9000/mcp" } } }));
    assert.equal(await agyFailures(), undefined, "another server only");

    writeFileSync(
      antigravityMcpConfigPath(),
      JSON.stringify({ mcpServers: { relay: { serverUrl: "http://127.0.0.1:8765/mcp/antigravity" } } }),
    );
    assert.deepEqual(await agyFailures(), ["Relay hooks installed for Antigravity (agy and the App)"], "relay configured");
  } finally {
    rmSync(process.env.HOME, { recursive: true, force: true });
    process.env.HOME = savedHome;
  }
});

test("agy is told its send waits at most 150 s and that relayed messages arrive as [Relay] user messages; other providers are not", async () => {
  const bridge = await startBridge({ desktop: recordingDesktop().desktop });
  const agy = await connect(bridge, "antigravity");
  const claude = await connect(bridge, "claude");
  const codex = await connect(bridge, "codex");
  try {
    const text = agy.getInstructions() ?? "";
    assert.match(text, /send blocks for at most 150 seconds/);
    assert.match(text, /user message that starts with \[Relay\] from <provider> \(role "<role>"\)/);
    for (const other of [claude, codex]) assert.doesNotMatch(other.getInstructions() ?? "", /150 seconds/);

    const send = (await agy.listTools()).tools.find((t) => t.name === "send");
    const wait = (send?.inputSchema.properties?.wait as { description?: string } | undefined)?.description ?? "";
    assert.doesNotMatch(wait, /Codex only/);
    assert.match(wait, /Antigravity/);
  } finally {
    await Promise.allSettled([agy.close(), claude.close(), codex.close()]);
    await bridge.close();
  }
});

// Payload shapes as the Antigravity App 2.37.0 sends them to hooks (seen live on 2026-12-01).
const APP_CONV = "e5ec5eb5-50cb-48a6-86d4-7b53fdc36829";
const appBase = () => ({
  artifactDirectoryPath: `/Users/someone/.gemini/antigravity/brain/${APP_CONV}`,
  conversationId: APP_CONV,
  cwd: "",
  modelName: "gemini-4-hydrogen-tiered-high",
  transcriptPath: `/Users/someone/.gemini/antigravity/brain/${APP_CONV}/.system_generated/logs/transcript_full.jsonl`,
  workspacePaths: [],
});
const appInvocation = () => ({ ...appBase(), hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 2 });
const appStop = () => ({ ...appBase(), hookEventName: "Stop", executionNum: 0, terminationReason: "NO_TOOL_CALL", error: "", fullyIdle: true, continuationActive: false });

type Job = { id: string; conversationId: string; text: string };

/** One long poll of `relay sidecar antigravity`: the next job, or null when Relay had none within `waitMs`. */
async function sidecarPoll(bridge: BridgeHttpServer, waitMs = 2000): Promise<Job | null> {
  const response = await fetch(new URL(`/sidecar/antigravity/next?wait=${waitMs}`, bridge.url));
  if (response.status === 204) return null;
  assert.equal(response.status, 200);
  return (await response.json()) as Job;
}

/** What the sidecar posts once agentapi ran; no error = agentapi took the message. */
async function sidecarAnswer(bridge: BridgeHttpServer, id: string, error?: string) {
  const response = await fetch(new URL("/sidecar/antigravity/result", bridge.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, ...(error === undefined ? {} : { error }) }),
  });
  assert.equal(response.status, 200);
}

/**
 * claude "cl-1" (architect) and an App session "app-1" (executor), linked through the App's register hook.
 * The hooks carry an iTerm2 session on purpose: an App conversation must never be typed into, even then.
 */
async function linkedApp(options: Partial<BridgeHttpServerOptions>) {
  const bridge = await startBridge(options);
  const claude = await connect(bridge, "claude");
  const app = await connect(bridge, "antigravity");
  const cl = await register(claude, "cl-1", "architect");
  const call = {
    ...appBase(),
    hookEventName: "PreToolUse",
    stepIdx: 2,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "relay", ToolName: "register", Arguments: { sessionId: "app-1", role: "executor", token: cl.token } } },
  };
  await hook(bridge, "PreToolUse", call);
  await register(app, "app-1", "executor", cl.token);
  await hook(bridge, "PostToolUse", call);
  await hook(bridge, "Stop", appStop());
  const send = (message: string, extra: object = {}) =>
    claude.callTool({ name: "send", arguments: { message, selfSessionId: "cl-1", role: "executor", ...extra } });
  return {
    bridge,
    send,
    async close() {
      await Promise.allSettled([claude.close(), app.close()]);
      await bridge.close();
    },
  };
}

test("a message to an idle App conversation goes through the sidecar and succeeds once the App starts a turn; nothing is typed", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop });
  try {
    await sidecarPoll(pair.bridge, 10);
    const job = sidecarPoll(pair.bridge);
    const sending = pair.send("please review batch 2");
    const taken = (await job)!;
    assert.deepEqual({ conversationId: taken.conversationId, text: taken.text }, { conversationId: APP_CONV, text: `${header}\n\nplease review batch 2` });
    await sidecarAnswer(pair.bridge, taken.id);
    assert.deepEqual(await hook(pair.bridge, "PreInvocation", appInvocation()), {});
    const result = await sending;
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(JSON.parse(textOf(result)), { sent: true });
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("an idle App conversation that takes the message but starts no turn in the window fails the send", async () => {
  const { desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop, acceptWindowMs: 200 });
  try {
    await sidecarPoll(pair.bridge, 10);
    const job = sidecarPoll(pair.bridge);
    const sending = pair.send("please review batch 2");
    await sidecarAnswer(pair.bridge, (await job)!.id);
    const result = await sending;
    assert.equal(result.isError, true);
    assert.match(textOf(result), new RegExp(`App conversation ${APP_CONV} did not start a turn within 0.2 s`));
  } finally {
    await pair.close();
  }
});

test("when agentapi fails, the send fails with its error", async () => {
  const { desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop });
  try {
    await sidecarPoll(pair.bridge, 10);
    const job = sidecarPoll(pair.bridge);
    const sending = pair.send("please review batch 2");
    await sidecarAnswer(pair.bridge, (await job)!.id, "conversation not found");
    const result = await sending;
    assert.equal(result.isError, true);
    assert.match(textOf(result), new RegExp(`^agentapi send-message failed for App conversation ${APP_CONV}: conversation not found$`));
  } finally {
    await pair.close();
  }
});

test("without a connected sidecar a send to an App conversation fails at once with the setup hint, and nothing waits for a later sidecar", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop });
  try {
    const result = await pair.send("please review batch 2");
    assert.equal(result.isError, true);
    assert.match(textOf(result), /sidecar is not connected/);
    assert.match(textOf(result), /relay doctor/);
    assert.equal(await sidecarPoll(pair.bridge, 50), null);
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("a normal message to a busy App conversation goes to the sidecar at once (the App queues it), and send returns without a new turn", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop, acceptWindowMs: 200 });
  try {
    await hook(pair.bridge, "PreInvocation", appInvocation());
    await sidecarPoll(pair.bridge, 10);
    const job = sidecarPoll(pair.bridge);
    const sending = pair.send("batch 3 is next");
    const taken = (await job)!;
    assert.equal(taken.text, `${header}\n\nbatch 3 is next`);
    await sidecarAnswer(pair.bridge, taken.id);
    const result = await sending;
    assert.equal(result.isError, undefined, textOf(result));
    // The App runs it after this turn on its own: nothing waits in Relay for the Stop.
    await hook(pair.bridge, "Stop", appStop());
    assert.equal(await sidecarPoll(pair.bridge, 50), null);
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("an urgent message to a busy App conversation goes in at its next model call, not through the sidecar", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop });
  try {
    await hook(pair.bridge, "PreInvocation", appInvocation());
    await sidecarPoll(pair.bridge, 10);
    const result = await pair.send("stop: wrong file", { urgent: true });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(await sidecarPoll(pair.bridge, 50), null);
    assert.deepEqual(await hook(pair.bridge, "PreInvocation", appInvocation()), {
      injectSteps: [{ userMessage: `${header}\n\nstop: wrong file` }],
    });
    assert.deepEqual(await hook(pair.bridge, "PreInvocation", appInvocation()), {});
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("an urgent message that missed the last model call of the turn goes through the sidecar after Stop", async () => {
  const { writes, desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop });
  try {
    await hook(pair.bridge, "PreInvocation", appInvocation());
    await sidecarPoll(pair.bridge, 10);
    assert.equal((await pair.send("stop: wrong file", { urgent: true })).isError, undefined);
    const job = sidecarPoll(pair.bridge);
    await hook(pair.bridge, "Stop", appStop());
    const taken = (await job)!;
    assert.deepEqual({ conversationId: taken.conversationId, text: taken.text }, { conversationId: APP_CONV, text: `${header}\n\nstop: wrong file` });
    await sidecarAnswer(pair.bridge, taken.id);
    assert.deepEqual(writes, []);
  } finally {
    await pair.close();
  }
});

test("the sidecar command hands each message to agentapi send-message and reports agentapi's error back to the send", async () => {
  const bin = mkdtempSync(path.join(tmpdir(), "relay-agentapi-"));
  const calls = path.join(bin, "calls.txt");
  // A stand-in for the App's agentapi: records its arguments, fails for one conversation text.
  writeFileSync(
    path.join(bin, "agentapi"),
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${calls}\ncase "$4" in *fail*) echo '{"error": "conversation not found"}'; exit 1;; esac\necho '{"response":{"sendMessage":{"recipientId":"'"$3"'"}}}'\n`,
    { mode: 0o755 },
  );
  const { desktop } = recordingDesktop();
  const pair = await linkedApp({ desktop, acceptWindowMs: 200 });
  await hook(pair.bridge, "PreInvocation", appInvocation());
  const child = spawn(process.execPath, ["--experimental-strip-types", path.resolve("src/cli.ts"), "sidecar", "antigravity", "--url", pair.bridge.url.toString()], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  try {
    // Wait until the sidecar polls; a send before that fails as "not connected".
    const deadline = Date.now() + 5000;
    let result = await pair.send("-n is a flag, not an option");
    while (result.isError && /not connected/.test(textOf(result)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      result = await pair.send("-n is a flag, not an option");
    }
    assert.equal(result.isError, undefined, textOf(result));
    const { readFileSync } = await import("node:fs");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n").slice(0, 4), ["send-message", "--", APP_CONV, header]);

    const failed = await pair.send("please fail");
    assert.equal(failed.isError, true);
    assert.match(textOf(failed), new RegExp(`^agentapi send-message failed for App conversation ${APP_CONV}: conversation not found$`));
  } finally {
    child.kill();
    await pair.close();
    rmSync(bin, { recursive: true, force: true });
  }
});
