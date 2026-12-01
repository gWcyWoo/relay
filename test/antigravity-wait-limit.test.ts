import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createAntigravityTracker } from "../src/antigravity.ts";
import { createConnection, type DesktopDriver } from "../src/connections.ts";
import { createRelayState, DEFAULT_WAIT_LIMIT_MS, waitLimitNote } from "../src/relay-state.ts";

// This test has its own file, so its own process: mock timers replace the global clearTimeout, and a fetch
// socket left over from another test that closes meanwhile keeps its real keep-alive timer, which later
// fires for a collected parser and fails the run.
test("an agy send stops waiting at 150 s, before agy abandons the call at 3 min, though the relay limit is 240 s", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(DEFAULT_WAIT_LIMIT_MS, 240_000);
    const relay = createRelayState({ mintToken: () => "t1@127.0.0.1:8765" });
    // Nothing here reaches the desktop; a call would throw and fail the test.
    const desktop = {} as DesktopDriver;
    const antigravity = createAntigravityTracker({ desktop });
    relay.register({ sessionId: "cl-1", provider: "claude", role: "architect" });
    relay.register({ sessionId: "agy-1", provider: "antigravity", role: "executor" });
    relay.connect("cl-1", { provider: "claude", waitsForReply: false, requiresTransport: true, async deliver() {} });
    // The antigravity connection as Relay builds it; agy delivery never touches the MCP server.
    relay.connect("agy-1", createConnection("antigravity", { server: {} as McpServer, sessionId: "agy-1", desktop, antigravity }));
    relay.bind("agy-1", { sessionId: "cl-1", provider: "claude", role: "architect", token: "t1@127.0.0.1:8765" });

    let outcome: string | undefined;
    const pending = relay.send({ message: "batch 2 done; review?", selfSessionId: "agy-1", role: "architect" }).then((r) => (outcome = r));
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(149_999);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(outcome, undefined);
    mock.timers.tick(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(outcome, waitLimitNote(150_000));
    mock.timers.tick(DEFAULT_WAIT_LIMIT_MS);
    await pending;
  } finally {
    mock.timers.reset();
  }
});
