import { execFile } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AntigravityDesktop, AntigravityTracker } from "./antigravity.ts";
import type { Connection } from "./relay-state.ts";

const run = promisify(execFile);

/** What a delivery strategy may use to reach a session. */
export interface ConnectionContext {
  server: McpServer;
  sessionId: string;
  desktop: DesktopDriver;
  /** Follows agy conversations through their hooks; see antigravity.ts. */
  antigravity: AntigravityTracker;
}

/** Host-side actions used by strategies that drive a desktop app. Injectable for tests. */
export interface DesktopDriver extends AntigravityDesktop {
  /** Hand a URL to the app registered for its scheme (`open <url>` on macOS). */
  open(url: string): Promise<void>;
  /** Submit the prefilled composer in the named app with Return plus the given modifiers. */
  submit(appName: string, keys: SubmitKeys): Promise<void>;
  /** Whether the named app is installed. */
  appInstalled(appName: string): Promise<boolean>;
  /** Whether this process may send keystrokes (macOS Accessibility permission). */
  canSendKeystrokes(): Promise<boolean>;
  /**
   * Whether the Codex turn that was running at `since` in the given thread has ended.
   * Read from Codex's own thread history on this machine; throws if it cannot be read.
   */
  codexTurnEnded(threadId: string, since: Date): Promise<boolean>;
  /** How Codex desktop treats input that arrives while a turn is running (its `followUpQueueMode`). */
  codexFollowUpMode(): Promise<FollowUpMode>;
  /** Which key submits the Codex composer (its `composerEnterBehavior`). */
  codexComposerEnterBehavior(): Promise<ComposerEnterBehavior>;
  /** Whether the thread has a turn in progress right now, read from Codex's own rollout. */
  codexTurnRunning(threadId: string): Promise<boolean>;
  /**
   * Whether the thread took a message submitted at `since`: a new turn started, a user
   * message was injected into the running turn, or an item was queued behind it. Polls
   * Codex's rollout and queue until `timeoutMs`.
   */
  codexAccepted(threadId: string, since: Date, timeoutMs: number): Promise<boolean>;
  /**
   * Put a message in the Codex thread's follow-up queue and wake the thread. Codex desktop
   * starts it as a new turn when the thread is idle, or after the running turn ends.
   * Needs no focus and no keystroke. Throws if the message was not queued.
   */
  codexQueue(threadId: string, text: string): Promise<void>;
  /** Whether this process may control iTerm2 through Apple Events (macOS Automation permission). */
  canControlIterm(): Promise<boolean>;
  /** The agy hook events that do not run this node and Relay by absolute path in global hooks.json. */
  antigravityHooksMissing(): Promise<string[]>;
  /** Whether agy's global mcp_config.json lists a server at Relay's /mcp/antigravity endpoint. */
  antigravityUsesRelay(): Promise<boolean>;
  /** Whether the Antigravity App runs Relay's sidecar: its sidecar.json exists and config.json enables it. */
  antigravitySidecarEnabled(): Promise<boolean>;
}

export interface SubmitKeys {
  command: boolean;
  shift: boolean;
}

/** Codex desktop's follow-up behavior: queue behind the running turn, steer it, or interrupt it. */
export type FollowUpMode = "queue" | "steer" | "interrupt";
/** Codex desktop's composer: Enter submits, or Cmd+Enter does (always, or only for multi-line text). */
export type ComposerEnterBehavior = "enter" | "cmdIfMultiline" | "cmdAlways";

function codexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

export function codexConfigPath(): string {
  return join(codexHome(), "config.toml");
}

/** Codex's thread index; it maps a thread id to its rollout file. */
export function codexStatePath(): string {
  return join(codexHome(), "state_5.sqlite");
}

/** Codex desktop's follow-up queue: messages waiting behind a running turn. */
export function codexQueuePath(): string {
  return join(codexHome(), "queue_1.sqlite");
}

/** A `[desktop]` setting from config.toml, validated against its allowed values; absent means the app default. */
async function codexDesktopSetting<T extends string>(key: string, allowed: readonly T[], fallback: T): Promise<T> {
  let toml: string;
  try {
    toml = await readFile(codexConfigPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
  const desktop = /^\[desktop\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1] ?? "";
  const value = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m").exec(desktop)?.[1];
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${codexConfigPath()}: ${key} is "${value}"; expected ${allowed.slice(0, -1).join(", ")} or ${allowed.at(-1)}`);
  }
  return value as T;
}

/** The osascript body that submits the composer; exported so the key combination is testable. */
export function returnKeystrokeScript(appName: string, { command, shift }: SubmitKeys): string {
  const modifiers = [command && "command down", shift && "shift down"].filter(Boolean);
  const keys = modifiers.length ? `keystroke return using {${modifiers.join(", ")}}` : "keystroke return";
  return `tell application "System Events" to tell process "${appName}" to ${keys}`;
}

const TURN_START = '"type":"task_started"';
const TURN_END = ['"type":"task_complete"', '"type":"turn_aborted"'];

/** Read a rollout file from the end, 64 KB at a time, until `done(tail)` answers or the file is exhausted. */
async function scanTail<T>(path: string, done: (tail: string) => T | undefined, fallback: T): Promise<T> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const chunk = 64 * 1024;
    let tail = "";
    let position = size;
    while (position > 0) {
      const length = Math.min(chunk, position);
      position -= length;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, position);
      tail = buffer.toString("utf8") + tail;
      const result = done(tail);
      if (result !== undefined) return result;
    }
    return fallback;
  } finally {
    await handle.close();
  }
}

/** Whether the last turn event in a rollout file is a start without an end. */
function lastTurnOpen(path: string): Promise<boolean> {
  return scanTail(
    path,
    (tail) => {
      const started = tail.lastIndexOf(TURN_START);
      const ended = Math.max(...TURN_END.map((m) => tail.lastIndexOf(m)));
      return started !== -1 || ended !== -1 ? started > ended : undefined;
    },
    false,
  );
}

const USER_ITEM = '"role":"user"';

/** Whether a turn started or a user message was recorded at or after `since` (rollout timestamps are ISO, so they compare as strings). */
function rolloutTookInputSince(path: string, since: Date): Promise<boolean> {
  const floor = since.toISOString();
  return scanTail(
    path,
    (tail) => {
      const firstNewline = tail.indexOf("\n");
      const complete = tail.slice(firstNewline + 1);
      for (const line of complete.split("\n")) {
        const stamp = /"timestamp":"([^"]+)"/.exec(line)?.[1];
        if (stamp === undefined || stamp < floor) continue;
        if (line.includes(TURN_START) || line.includes(USER_ITEM)) return true;
      }
      // Once the oldest complete line predates `since`, nothing earlier can match.
      const oldest = /"timestamp":"([^"]+)"/.exec(complete)?.[1];
      return oldest !== undefined && oldest < floor ? false : undefined;
    },
    false,
  );
}

/** Codex keeps per-turn status in this database; a turn gets its row when it ends. */
export function codexHistoryPath(): string {
  return join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "thread_history_1.sqlite");
}

let sqlite: Promise<typeof import("node:sqlite")> | undefined;

/** node:sqlite, loaded on first use without its ExperimentalWarning (which would read as a problem in `relay doctor`). */
function loadSqlite(): Promise<typeof import("node:sqlite")> {
  sqlite ??= (async () => {
    const original = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      if (String(warning).includes("SQLite is an experimental feature")) return;
      (original as (warning: string | Error, ...rest: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      return await import("node:sqlite");
    } finally {
      process.emitWarning = original;
    }
  })();
  return sqlite;
}

/** The Codex CLI inside the ChatGPT app; its `queue` command writes the app's follow-up queue. */
const CODEX_CLI = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

/** The display name of the app macOS has in front. System Events' "frontmost" can be wrong; lsappinfo is not. */
async function frontAppName(): Promise<string> {
  const asn = (await run("lsappinfo", ["front"])).stdout.trim();
  const info = (await run("lsappinfo", ["info", "-only", "name", asn])).stdout;
  const name = /"LSDisplayName"="(.*)"/.exec(info)?.[1];
  if (name === undefined) throw new Error(`lsappinfo gave no front app name: ${info.trim() || asn}`);
  return name;
}

export const macDesktop: DesktopDriver = {
  async open(url) {
    await run("open", [url]);
  },
  async submit(appName, keys) {
    // The deep link focuses the composer; Return submits it. Needs Accessibility
    // permission for the app that launched Relay (System Settings > Privacy & Security).
    // macOS may refuse to bring the app forward for a background Relay: the active app
    // only yields and Finder comes to the front. A keystroke always goes to the front app,
    // so Return is pressed only when the app is really in front.
    let front = "";
    for (let attempt = 0; attempt < 3 && front !== appName; attempt++) {
      await run("osascript", ["-e", `tell application "${appName}" to activate`, "-e", "delay 1"]);
      front = await frontAppName();
    }
    if (front !== appName) throw new Error(`${appName} did not come to the front (the front app is ${front}), so Relay pressed no key`);
    await run("osascript", ["-e", returnKeystrokeScript(appName, keys)]);
  },
  async appInstalled(appName) {
    try {
      await run("open", ["-Ra", appName]);
      return true;
    } catch {
      return false;
    }
  },
  async canSendKeystrokes() {
    try {
      // An empty keystroke types nothing but still needs the permission.
      await run("osascript", ["-e", 'tell application "System Events" to keystroke ""']);
      return true;
    } catch {
      return false;
    }
  },
  async codexTurnEnded(threadId, since) {
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(codexHistoryPath(), { readOnly: true });
    try {
      const at = Math.floor(since.getTime() / 1000);
      const row = db
        .prepare(
          "select 1 from thread_turns where thread_id = ? and started_at <= ? and completed_at >= ? limit 1",
        )
        .get(threadId, at, at);
      return row !== undefined;
    } finally {
      db.close();
    }
  },
  codexFollowUpMode() {
    // The app persists its settings under [desktop] in config.toml; a key is absent only
    // before the app ever wrote them, and then the app default applies.
    return codexDesktopSetting("followUpQueueMode", ["queue", "steer", "interrupt"], "steer");
  },
  codexComposerEnterBehavior() {
    return codexDesktopSetting("composerEnterBehavior", ["enter", "cmdIfMultiline", "cmdAlways"], "enter");
  },
  async codexTurnRunning(threadId) {
    return lastTurnOpen(await rolloutPathOf(threadId));
  },
  async codexAccepted(threadId, since, timeoutMs) {
    const rollout = await rolloutPathOf(threadId);
    const { DatabaseSync } = await loadSqlite();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await rolloutTookInputSince(rollout, since)) return true;
      const queue = new DatabaseSync(codexQueuePath(), { readOnly: true });
      try {
        const row = queue
          .prepare("select 1 from queued_items where thread_id = ? and created_at_ms >= ? limit 1")
          .get(threadId, since.getTime());
        if (row !== undefined) return true;
      } finally {
        queue.close();
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, deadline - Date.now())));
    }
  },
  async codexQueue(threadId, text) {
    // The CLI bundled with the app matches the app's queue format. The wake link makes the
    // app resume the thread if its queue is not empty (it also starts a closed app); it
    // opens no window, and -g keeps the app in the background.
    await run(CODEX_CLI, ["queue", "--thread", threadId, "--message", text]);
    await run("open", ["-g", `codex://threads/wake/${encodeURIComponent(threadId)}`]);
  },
  async itermWrite(sessionUuid, text) {
    // `write text` types into the session as if typed and ends with Return; agy queues it
    // behind a running turn. Arguments go through argv so the text needs no escaping.
    await run("osascript", ["-e", ITERM_WRITE_SCRIPT, sessionUuid, text]);
  },
  async canControlIterm() {
    try {
      await run("osascript", ["-e", 'tell application "iTerm2" to get version']);
      return true;
    } catch {
      return false;
    }
  },
  async antigravityHooksMissing() {
    let hooks: unknown;
    try {
      hooks = JSON.parse(await readFile(antigravityHooksPath(), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [...ANTIGRAVITY_HOOK_EVENTS];
      throw error;
    }
    const commands = new Map<string, string[]>();
    for (const definition of Object.values(hooks as Record<string, Record<string, unknown>>)) {
      if (definition?.enabled === false) continue;
      for (const event of ANTIGRAVITY_HOOK_EVENTS) {
        const handlers = (definition?.[event] ?? []) as Array<{ command?: string; hooks?: Array<{ command?: string }> }>;
        // Tool events nest handlers under a matcher; the others list them directly.
        const found = handlers.flatMap((h) => [h.command, ...(h.hooks ?? []).map((n) => n.command)]);
        commands.set(event, [...(commands.get(event) ?? []), ...found.filter((c): c is string => typeof c === "string")]);
      }
    }
    return ANTIGRAVITY_HOOK_EVENTS.filter(
      (event) => !(commands.get(event) ?? []).some((c) => isAbsoluteRelayHook(c, event)),
    );
  },
  async antigravityUsesRelay() {
    let text: string;
    try {
      text = await readFile(antigravityMcpConfigPath(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    // agy leaves an empty file when no server is configured.
    if (text.trim() === "") return false;
    const config = JSON.parse(text) as { mcpServers?: Record<string, { serverUrl?: unknown }> };
    return Object.values(config.mcpServers ?? {}).some(
      (server) => typeof server?.serverUrl === "string" && server.serverUrl.includes("/mcp/antigravity"),
    );
  },
  async antigravitySidecarEnabled() {
    const sidecar = (await readJson(antigravitySidecarPath())) as { args?: unknown } | undefined;
    const config = (await readJson(antigravityConfigPath())) as { sidecars?: Record<string, { enabled?: unknown }> } | undefined;
    const args = Array.isArray(sidecar?.args) ? sidecar.args : [];
    return args.includes("sidecar") && args.includes("antigravity") && config?.sidecars?.[ANTIGRAVITY_SIDECAR_ID]?.enabled === true;
  },
};

/** Parsed JSON file, or undefined when it does not exist. */
async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const ITERM_WRITE_SCRIPT = `on run argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if unique ID of s is (item 1 of argv) then
            tell s to write text (item 2 of argv)
            return
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "No iTerm2 session " & (item 1 of argv)
end run`;

/** The hook events Relay needs from agy (see antigravity.ts). */
export const ANTIGRAVITY_HOOK_EVENTS = ["PreToolUse", "PostToolUse", "PreInvocation", "Stop"] as const;

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Whether a hook command runs node and Relay's bin/relay.js by absolute path, so it works without a shell profile PATH. */
function isAbsoluteRelayHook(command: string, event: string): boolean {
  const absExec = "(?:'\\/(?:[^']|'\\\\'')*'|\\/\\S+)";
  const absRelay = "(?:'\\/(?:[^']|'\\\\'')*\\/bin\\/relay\\.js'|\\/\\S*\\/bin\\/relay\\.js)";
  return new RegExp(`^\\s*${absExec}\\s+${absRelay}\\s+hook\\s+antigravity\\s+${event}(?:\\s|$)`).test(command);
}

/** hooks.json content using absolute paths, because the App does not load the shell profile that puts node on PATH. */
export function antigravityHooksSnippet(events: readonly string[]): string {
  const relayBin = fileURLToPath(new URL("../bin/relay.js", import.meta.url));
  const command = `${shellQuote(process.execPath)} ${shellQuote(relayBin)}`;
  const relay: Record<string, unknown[]> = {};
  for (const event of events) {
    const handler = { type: "command", command: `${command} hook antigravity ${event}`, timeout: 10 };
    relay[event] = event.endsWith("ToolUse") ? [{ matcher: "", hooks: [handler] }] : [handler];
  }
  return JSON.stringify({ relay }, null, 2);
}

/** agy's global hooks file; agy also reads a workspace .agents/hooks.json. */
export function antigravityHooksPath(): string {
  return join(homedir(), ".gemini", "config", "hooks.json");
}

/** agy's global MCP server list, written by `agy mcp add`. */
export function antigravityMcpConfigPath(): string {
  return join(homedir(), ".gemini", "config", "mcp_config.json");
}

/** The directory name of Relay's sidecar in the Antigravity App; it is also the sidecar's ID. */
export const ANTIGRAVITY_SIDECAR_ID = "relay";

export function antigravitySidecarPath(): string {
  return join(homedir(), ".gemini", "config", "sidecars", ANTIGRAVITY_SIDECAR_ID, "sidecar.json");
}

/** The App's settings; sidecars run only when enabled here. */
export function antigravityConfigPath(): string {
  return join(homedir(), ".gemini", "config", "config.json");
}

/** sidecar.json for Relay's sidecar; absolute paths, because the App does not load the shell profile that puts node on PATH. */
export function antigravitySidecarSnippet(): string {
  const relayBin = fileURLToPath(new URL("../bin/relay.js", import.meta.url));
  return JSON.stringify(
    {
      display_name: "Relay",
      description: "Delivers Relay messages to App conversations with agentapi send-message.",
      command: process.execPath,
      args: [relayBin, "sidecar", "antigravity"],
      restart_policy: "always",
    },
    null,
    2,
  );
}

async function rolloutPathOf(threadId: string): Promise<string> {
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(codexStatePath(), { readOnly: true });
  try {
    const row = db.prepare("select rollout_path from threads where id = ?").get(threadId) as
      | { rollout_path: string }
      | undefined;
    if (row === undefined) throw new Error(`No Codex thread ${threadId} in ${codexStatePath()}`);
    return row.rollout_path;
  } finally {
    db.close();
  }
}

/** Something a provider needs before Relay can reach its sessions. */
export interface Requirement {
  name: string;
  /** What the user must do when the check fails or cannot be run here; read after check, so it may name what check found. */
  fix: string;
  /** true = satisfied, false = not satisfied, null = cannot be checked from the server. */
  check(): Promise<boolean | null>;
}

export interface SetupCheck {
  name: string;
  ok: boolean | null;
  fix: string;
}

interface ProviderStrategy {
  connect(context: ConnectionContext): Connection;
  requirements(desktop: DesktopDriver): Requirement[];
  /** Whether this machine is set up to use the provider with Relay; startup checks skip it when not. Absent = always. */
  inUse?(desktop: DesktopDriver): Promise<boolean>;
  /**
   * The client only enables pushes when it (re)connects, and it confirms the permission after
   * connecting; a register on an old connection is answered with "session unknown" once so
   * the client reconnects and pushes work. Claude Code behaves this way.
   */
  reinitOnLateRegister?: boolean;
}

/** Claude Code accepts pushes as `notifications/claude/channel`, but only in sessions started with channels enabled. */
const claude: ProviderStrategy = {
  reinitOnLateRegister: true,
  connect: ({ server }) => ({
    provider: "claude",
    waitsForReply: false,
    requiresTransport: true,
    async deliver(message, from) {
      await (server.server.notification as (n: unknown) => Promise<void>)({
        method: "notifications/claude/channel",
        params: {
          content: message,
          meta: { from: from.sessionId, provider: from.provider, role: from.role },
        },
      });
    },
  }),
  requirements: () => [
    {
      name: "channel pushes enabled in the Claude session",
      fix: "Start the session from the CLI with: claude --dangerously-load-development-channels server:relay and accept the dialog. Sessions created in the desktop app cannot receive pushes.",
      check: async () => null,
    },
  ],
};

/**
 * Codex desktop (ChatGPT.app). Its MCP client cannot be pushed to, and the Codex
 * sessionId is its thread id. A request from Codex still blocks in send for the reply;
 * this path is for messages sent while Codex is idle, including a reply that comes
 * after Codex ended the turn that called send. A normal message goes into the
 * thread's follow-up queue through the app's `codex queue`; an urgent one opens
 * `codex://threads/<id>?prompt=` and is submitted with a keystroke, because only the
 * composer can steer a running turn.
 */
const codex: ProviderStrategy = {
  connect: ({ sessionId, desktop }) => ({
    provider: "codex",
    waitsForReply: true,
    requiresTransport: false,
    // Codex may end its turn while the send is still open; the turn's end is recorded
    // in its thread history, so a reply after that point goes through the deep link.
    attending: async (since) => !(await desktop.codexTurnEnded(sessionId, since)),
    async deliver(message, from, { urgent }) {
      const who = from.role ? ` (role "${from.role}")` : "";
      const reply = from.role ? `send(role="${from.role}")` : `send(target="${from.sessionId}")`;
      const header = `[Relay] from ${from.provider}${who}. Reply with ${reply}.`;
      const text = `${header}\n\n${message}`;
      // A normal message waits behind a running turn, which is what the app's queue does;
      // it needs no focus, so macOS cannot misdirect it.
      if (!urgent) {
        try {
          await desktop.codexQueue(sessionId, text);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`Codex thread ${sessionId} did not get the message: ${reason}`);
        }
        return;
      }
      // An urgent message must steer the running turn. Only the composer can do that:
      // the app's follow-up mode decides whether new input queues or steers,
      // and one key combination does the opposite for a single message. Which combination
      // depends on how the composer submits: Enter → Cmd+Return; Cmd+Enter → Cmd+Shift+Return.
      // Idle threads take the message as a new turn, so only the plain submit key is needed.
      const [mode, enter, running] = await Promise.all([
        desktop.codexFollowUpMode(),
        desktop.codexComposerEnterBehavior(),
        desktop.codexTurnRunning(sessionId),
      ]);
      const invert = running && mode === "queue";
      const keys: SubmitKeys = enter === "enter" ? { command: invert, shift: false } : { command: true, shift: invert };
      const url = `codex://threads/${encodeURIComponent(sessionId)}?prompt=${encodeURIComponent(text)}`;
      const since = new Date();
      await desktop.open(url);
      try {
        await desktop.submit("ChatGPT", keys);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Message is in the Codex composer for thread ${sessionId} but was not submitted: ${reason}. ` +
            "Press Return in Codex, or grant Accessibility permission to the app that launched Relay.",
        );
      }
      // The keystroke has no return value: a locked screen, a stolen focus or a slow thread
      // switch swallow it silently. Steering shows up later than a new or queued turn.
      const window = invert ? 25_000 : 10_000;
      if (!(await desktop.codexAccepted(sessionId, since, window))) {
        throw new Error(
          `Codex thread ${sessionId} did not accept the message within ${window / 1000} s (no new turn, queued item or injected message); ` +
            "it is probably still in the composer. Is the Mac locked or the display off? Resend when Codex is visible.",
        );
      }
    },
  }),
  requirements: (desktop) => [
    {
      name: "ChatGPT desktop app installed",
      fix: "Install the ChatGPT desktop app; Relay queues Codex messages with the codex CLI inside it and opens urgent ones through its codex:// scheme.",
      check: () => desktop.appInstalled("ChatGPT"),
    },
    {
      name: "Accessibility permission for the app that launched Relay",
      fix: "System Settings > Privacy & Security > Accessibility: enable the app you start Relay from (e.g. Terminal). Without it urgent messages land in the Codex composer but are not submitted.",
      check: () => desktop.canSendKeystrokes(),
    },
    {
      name: "Codex thread history readable",
      fix: `Relay reads ${codexHistoryPath()} to tell whether a Codex turn is still waiting in send. Run Codex once so the file exists, or set CODEX_HOME to its directory.`,
      check: () =>
        desktop.codexTurnEnded("relay-setup-probe", new Date()).then(
          () => true,
          () => false,
        ),
    },
    {
      name: "Codex thread state readable",
      fix: `Relay reads ${codexStatePath()} to find a thread's rollout and tell whether a turn is running. Run Codex once so the file exists, or set CODEX_HOME to its directory.`,
      check: () =>
        desktop.codexTurnRunning("relay-setup-probe").then(
          () => true,
          (error: Error) => /^No Codex thread /.test(error.message),
        ),
    },
    {
      name: "Codex registers with its thread id as sessionId",
      fix: "In Codex, call register with sessionId set to the current thread id (the id in ~/.codex/sessions/.../rollout-*-<id>.jsonl).",
      check: async () => null,
    },
  ],
};

/** Providers with no push channel only receive as the return value of a waiting send. */
const waitOnly = (provider: string): ProviderStrategy => ({
  connect: () => ({
    provider,
    waitsForReply: true,
    requiresTransport: true,
    async deliver() {
      throw new Error(`${provider} sessions cannot receive pushes; the target must be waiting in send`);
    },
  }),
  requirements: () => [],
});

/**
 * Antigravity CLI (`agy`): delivered through its hooks and its iTerm2 tab; see antigravity.ts.
 * A request from agy blocks in send for the reply, like Codex.
 */
const antigravity: ProviderStrategy = {
  connect: ({ sessionId, antigravity }) => antigravity.connect(sessionId),
  // agy is optional: only check its setup once its MCP config points at Relay.
  inUse: (desktop) => desktop.antigravityUsesRelay(),
  requirements: (desktop) => {
    let missing: string[] = [...ANTIGRAVITY_HOOK_EVENTS];
    return [
      {
        name: "Relay sidecar enabled in the Antigravity App",
        fix:
          `Only needed for conversations in the Antigravity App. Write ${antigravitySidecarPath()}:\n${antigravitySidecarSnippet()}\n` +
          `and add "sidecars": { "${ANTIGRAVITY_SIDECAR_ID}": { "enabled": true } } to ${antigravityConfigPath()}. The App starts the sidecar within seconds; it needs Relay on http://127.0.0.1:8765.`,
        check: async () => ((await desktop.appInstalled("Antigravity")) ? desktop.antigravitySidecarEnabled() : null),
      },
      {
        name: "iTerm2 installed",
        fix: "Install iTerm2 and run agy in it; Relay types messages into the iTerm2 tab of an idle agy session.",
        check: () => desktop.appInstalled("iTerm"),
      },
      {
        name: "iTerm2 controllable by Relay (Automation permission)",
        fix: "Run `osascript -e 'tell application \"iTerm2\" to get version'` from the app you start Relay from and allow the Automation prompt (System Settings > Privacy & Security > Automation).",
        check: () => desktop.canControlIterm(),
      },
      {
        name: "Relay hooks installed for Antigravity (agy and the App)",
        get fix() {
          return `Add the missing events (${missing.join(", ")}) to ${antigravityHooksPath()}; without them Relay cannot tell when a conversation is idle or which conversation registered:\n${antigravityHooksSnippet(missing)}`;
        },
        check: async () => {
          missing = await desktop.antigravityHooksMissing();
          return missing.length === 0;
        },
      },
    ];
  },
};

/** Delivery strategy per provider. Add a provider here to teach Relay how to reach its sessions. */
const strategies: Record<string, ProviderStrategy> = { claude, codex, antigravity };

/** Whether a late register on an existing connection must force the client to reconnect (see ProviderStrategy). */
export function reinitsOnLateRegister(provider: string): boolean {
  return strategies[provider]?.reinitOnLateRegister === true;
}

export function knownProviders(): string[] {
  return Object.keys(strategies);
}

export function createConnection(provider: string, context: ConnectionContext): Connection {
  return (strategies[provider] ?? waitOnly(provider)).connect(context);
}

/** The failed setup checks of each provider in use on this machine, as reported when Relay starts. */
export async function startupSetupFailures(
  desktop: DesktopDriver,
): Promise<Array<{ provider: string; failed: SetupCheck[] }>> {
  const result: Array<{ provider: string; failed: SetupCheck[] }> = [];
  for (const provider of knownProviders()) {
    const inUse = strategies[provider]?.inUse;
    if (inUse !== undefined && !(await inUse(desktop))) continue;
    const failed = (await checkSetup(provider, desktop)).filter((c) => c.ok === false);
    if (failed.length > 0) result.push({ provider, failed });
  }
  return result;
}

/** Run a provider's setup checks; the result is meant to be shown to the user. */
export async function checkSetup(provider: string, desktop: DesktopDriver): Promise<SetupCheck[]> {
  const requirements = (strategies[provider] ?? waitOnly(provider)).requirements(desktop);
  return Promise.all(
    requirements.map(async (requirement) => {
      const ok = await requirement.check();
      return { name: requirement.name, ok, fix: requirement.fix };
    }),
  );
}
