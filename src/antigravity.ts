/**
 * Antigravity CLI (`agy`). Its MCP client cannot be pushed to, so Relay follows each
 * conversation through agy's lifecycle hooks: `relay hook antigravity <event>` posts every
 * hook event here, and the answer is what agy reads from the hook's stdout. The hooks tell
 * Relay which conversation and iTerm2 tab a Relay session lives in (the PreToolUse of its
 * register call) and whether agy is idle at its prompt, calling the model, or inside a tool.
 */
import type { Connection, Sender } from "./relay-state.ts";

/** What the antigravity strategy needs from the host. */
export interface AntigravityDesktop {
  /** Type `text` into the iTerm2 session with this unique ID and press Return. */
  itermWrite(sessionUuid: string, text: string): Promise<void>;
}

export interface AntigravityTracker {
  /** Handle one hook event; the result is the JSON agy reads from the hook's stdout. */
  handleHook(event: string, payload: Record<string, unknown>, terminal?: string): Promise<Record<string, unknown>>;
  /** Delivery for a Relay session registered from agy. */
  connect(sessionId: string): Connection;
}

/** agy is idle at its prompt, calling the model, or running a tool (a permission dialog may be open). */
type Phase = "idle" | "model" | "tool";

interface Conversation {
  phase: Phase;
  /** Unique ID of the iTerm2 session agy runs in (the part of ITERM_SESSION_ID after the colon). */
  terminal?: string;
  /** Resolved by the next PreInvocation: agy took typed input as a turn. */
  accepted: Array<() => void>;
  /** Messages with their Relay header, oldest first; `inject` ones go in at the next model call, the rest are typed after Stop. */
  mailbox: Array<{ text: string; inject: boolean }>;
  /** When the last turn of this conversation ended. */
  stoppedAt?: Date;
}

/** Window in which agy must start a turn for text Relay typed into its prompt. */
export const DEFAULT_ACCEPT_WINDOW_MS = 10_000;

/** agy 1.3.5 abandons an MCP tool call after 3 min; a blocked send returns well before that. */
export const ANTIGRAVITY_WAIT_LIMIT_MS = 150_000;

function relayHeader(from: Sender): string {
  const who = from.role ? ` (role "${from.role}")` : "";
  const reply = from.role ? `send(role="${from.role}")` : `send(target="${from.sessionId}")`;
  return `[Relay] from ${from.provider}${who}. Reply with ${reply}.`;
}

/** The sessionId a register call carries, when this PreToolUse is one. */
function registeredSessionId(payload: Record<string, unknown>): string | undefined {
  const call = payload.toolCall as { name?: unknown; args?: { ToolName?: unknown; Arguments?: { sessionId?: unknown; role?: unknown } } } | undefined;
  const args = call?.args;
  if (call?.name !== "call_mcp_tool" || args?.ToolName !== "register") return undefined;
  const { sessionId, role } = args.Arguments ?? {};
  return typeof sessionId === "string" && typeof role === "string" ? sessionId : undefined;
}

/** The sender of a Relay send call, when this tool event is one. */
function sendingSessionId(payload: Record<string, unknown>): string | undefined {
  const call = payload.toolCall as { name?: unknown; args?: { ToolName?: unknown; Arguments?: { selfSessionId?: unknown } } } | undefined;
  const args = call?.args;
  if (call?.name !== "call_mcp_tool" || args?.ToolName !== "send") return undefined;
  const sender = args.Arguments?.selfSessionId;
  return typeof sender === "string" ? sender : undefined;
}

export function createAntigravityTracker(options: {
  desktop: AntigravityDesktop;
  acceptWindowMs?: number;
}): AntigravityTracker {
  const { desktop } = options;
  const acceptWindowMs = options.acceptWindowMs ?? DEFAULT_ACCEPT_WINDOW_MS;
  const conversations = new Map<string, Conversation>();
  /** Relay sessionId -> agy conversationId, learned from the register call's PreToolUse. */
  const conversationOf = new Map<string, string>();
  /** Relay sessionId -> when agy last finished one of its send calls (with the result, or by giving up). */
  const sendEndedAt = new Map<string, Date>();

  function conversation(id: string): Conversation {
    let c = conversations.get(id);
    if (!c) conversations.set(id, (c = { phase: "idle", accepted: [], mailbox: [] }));
    return c;
  }

  function waitForTurn(c: Conversation): Promise<boolean> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        c.accepted = c.accepted.filter((f) => f !== done);
        resolve(false);
      }, acceptWindowMs);
      c.accepted.push(done);
    });
  }

  /** Type what waited while agy was busy as one new turn; agy just stopped, so no dialog can be open. */
  function typeMailbox(c: Conversation): void {
    if (c.mailbox.length === 0 || c.terminal === undefined) return;
    const waiting = c.mailbox.splice(0);
    const text = waiting.map((m) => m.text).join("\n\n");
    const terminal = c.terminal;
    // After the hook's answer is on its way: agy queues typed input while it finishes the hook.
    setImmediate(() => {
      desktop.itermWrite(terminal, text).catch((error: Error) => {
        c.mailbox.unshift(...waiting);
        process.stderr.write(`antigravity: could not type queued messages into iTerm2 session ${terminal}: ${error.message}\n`);
      });
    });
  }

  return {
    async handleHook(event, payload, terminal) {
      const id = payload.conversationId;
      if (typeof id !== "string" || id === "") throw new Error(`Hook ${event} carries no conversationId`);
      const c = conversation(id);
      if (terminal) c.terminal = terminal.slice(terminal.indexOf(":") + 1);
      switch (event) {
        case "PreToolUse": {
          c.phase = "tool";
          const sessionId = registeredSessionId(payload);
          if (sessionId !== undefined) conversationOf.set(sessionId, id);
          // No opinion: agy's own permission rules decide.
          return { decision: "allow" };
        }
        case "PreInvocation": {
          c.phase = "model";
          for (const done of c.accepted.splice(0)) done();
          // agy shows injected steps as user messages before this model call: urgent ones steer the running turn.
          const inject = c.mailbox.filter((m) => m.inject);
          if (inject.length === 0) return {};
          c.mailbox = c.mailbox.filter((m) => !m.inject);
          return { injectSteps: inject.map((m) => ({ userMessage: m.text })) };
        }
        case "PostToolUse": {
          c.phase = "model";
          const sender = sendingSessionId(payload);
          if (sender !== undefined) sendEndedAt.set(sender, new Date());
          return {};
        }
        case "Stop":
          // fullyIdle is false while agy still has work of its own after this turn: it is not at its prompt yet.
          if (payload.fullyIdle === false) {
            c.phase = "model";
          } else {
            c.phase = "idle";
            c.stoppedAt = new Date();
            typeMailbox(c);
          }
          return { decision: "stop" };
        default:
          c.phase = event === "SessionStart" ? "idle" : "model";
          return {};
      }
    },

    connect(sessionId) {
      return {
        provider: "antigravity",
        waitsForReply: true,
        requiresTransport: false,
        waitLimitMs: ANTIGRAVITY_WAIT_LIMIT_MS,
        // agy gives up on a tool call after 3 min; a send it no longer reads has ended, or its turn has.
        async attending(since) {
          const ended = sendEndedAt.get(sessionId);
          const id = conversationOf.get(sessionId);
          const stopped = id === undefined ? undefined : conversations.get(id)?.stoppedAt;
          return !((ended !== undefined && ended > since) || (stopped !== undefined && stopped > since));
        },
        async deliver(message, from, { urgent }) {
          const id = conversationOf.get(sessionId);
          const c = id === undefined ? undefined : conversations.get(id);
          if (c === undefined) {
            throw new Error(
              `No Antigravity conversation is linked to ${sessionId}: Relay learns it from the agy hooks when the session registers. ` +
                "Install the hooks (each event runs `relay hook antigravity <event>`; see `relay doctor`), then register again from agy.",
            );
          }
          const text = `${relayHeader(from)}\n\n${message}`;
          // Outside iTerm2 Relay cannot type: the message waits for agy's next model call.
          if (c.terminal === undefined) {
            c.mailbox.push({ text, inject: true });
            return;
          }
          // Typing into a busy agy could answer a permission dialog; wait for the turn to end.
          if (c.phase !== "idle") {
            c.mailbox.push({ text, inject: urgent });
            return;
          }
          const accepted = waitForTurn(c);
          await desktop.itermWrite(c.terminal, text);
          if (!(await accepted)) {
            throw new Error(`Antigravity session ${sessionId} did not start a turn within ${acceptWindowMs / 1000} s of the typed message`);
          }
        },
      };
    },
  };
}
