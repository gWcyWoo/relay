/**
 * Antigravity: the CLI (`agy`) and the desktop App. Their MCP clients cannot be pushed to, so
 * Relay follows each conversation through Antigravity's lifecycle hooks: `relay hook antigravity
 * <event>` posts every hook event here, and the answer is what Antigravity reads from the hook's
 * stdout. The hooks tell Relay which conversation a Relay session lives in (the PreToolUse of its
 * register call), whether it runs in agy or in the App, and whether it is idle, calling the model,
 * or inside a tool. agy is reached by typing into its iTerm2 tab; the App is reached through
 * Relay's sidecar (`relay sidecar antigravity`), which runs `agentapi send-message` inside the App.
 */
import { randomUUID } from "node:crypto";
import type { Connection, Sender } from "./relay-state.ts";

/** What the antigravity strategy needs from the host. */
export interface AntigravityDesktop {
  /** Type `text` into the iTerm2 session with this unique ID and press Return. */
  itermWrite(sessionUuid: string, text: string): Promise<void>;
}

/** One message for Relay's sidecar to hand to `agentapi send-message`. */
export interface SidecarJob {
  id: string;
  conversationId: string;
  text: string;
}

export interface AntigravityTracker {
  /** Handle one hook event; the result is the JSON Antigravity reads from the hook's stdout. */
  handleHook(event: string, payload: Record<string, unknown>, terminal?: string): Promise<Record<string, unknown>>;
  /** Delivery for a Relay session registered from agy or the App. */
  connect(sessionId: string): Connection;
  /** The sidecar's long poll: the next message for the App, or undefined after `waitMs` or on abort. */
  nextSidecarJob(waitMs: number, signal?: AbortSignal): Promise<SidecarJob | undefined>;
  /** The sidecar's answer for a job: no error = agentapi took the message. false = no such job is open. */
  sidecarResult(id: string, error?: string): boolean;
}

/** Idle at its prompt, calling the model, or running a tool (in agy a permission dialog may be open). */
type Phase = "idle" | "model" | "tool";

interface Conversation {
  phase: Phase;
  /** The conversation lives in the Antigravity App (its hook paths are under ~/.gemini/antigravity/brain/). */
  app: boolean;
  /** Unique ID of the iTerm2 session agy runs in (the part of ITERM_SESSION_ID after the colon). */
  terminal?: string;
  /** Resolved by the next PreInvocation: the conversation took a message as a turn. */
  accepted: Array<() => void>;
  /** Messages with their Relay header, oldest first; `inject` ones go in at the next model call, the rest are sent after Stop. */
  mailbox: Array<{ text: string; inject: boolean }>;
  /** When the last turn of this conversation ended. */
  stoppedAt?: Date;
}

interface OpenJob extends SidecarJob {
  settle(error?: Error): void;
}

/** Window in which a conversation must start a turn for a message Relay gave it while idle. */
export const DEFAULT_ACCEPT_WINDOW_MS = 10_000;

/** agy 1.3.5 abandons an MCP tool call after 3 min; a blocked send returns well before that. */
export const ANTIGRAVITY_WAIT_LIMIT_MS = 150_000;

/** The sidecar is connected while it polls, or polled this recently (it polls again at once). */
const SIDECAR_SEEN_MS = 5_000;

/** Time for the sidecar to take a message and run agentapi (it answers in about 0.1 s). */
const DEFAULT_SIDECAR_ANSWER_MS = 15_000;

export const SIDECAR_SETUP_HINT =
  "Relay reaches Antigravity App conversations through its sidecar: install and enable it as `relay doctor` shows, and keep Relay on its default address.";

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

/** App conversations keep their files under ~/.gemini/antigravity/brain/; agy uses ~/.gemini/antigravity-cli/. */
function fromApp(payload: Record<string, unknown>): boolean {
  return [payload.transcriptPath, payload.artifactDirectoryPath].some(
    (p) => typeof p === "string" && p.includes("/.gemini/antigravity/brain/"),
  );
}

export function createAntigravityTracker(options: {
  desktop: AntigravityDesktop;
  acceptWindowMs?: number;
  sidecarAnswerMs?: number;
}): AntigravityTracker {
  const { desktop } = options;
  const acceptWindowMs = options.acceptWindowMs ?? DEFAULT_ACCEPT_WINDOW_MS;
  const sidecarAnswerMs = options.sidecarAnswerMs ?? DEFAULT_SIDECAR_ANSWER_MS;
  const conversations = new Map<string, Conversation>();
  /** Relay sessionId -> conversationId, learned from the register call's PreToolUse. */
  const conversationOf = new Map<string, string>();
  /** Relay sessionId -> when the conversation last finished one of its send calls (with the result, or by giving up). */
  const sendEndedAt = new Map<string, Date>();
  /** Sidecar state: messages not yet taken, polls that wait for one, and taken messages without an answer. */
  const sidecarQueue: OpenJob[] = [];
  const sidecarPolls: Array<(job: OpenJob) => void> = [];
  const sidecarTaken = new Map<string, OpenJob>();
  let sidecarSeenAt = 0;

  function conversation(id: string): Conversation {
    let c = conversations.get(id);
    if (!c) conversations.set(id, (c = { phase: "idle", app: false, accepted: [], mailbox: [] }));
    return c;
  }

  /** Hand `text` to an idle conversation with `give`; resolves once the conversation starts a turn, fails if it starts none in the window. */
  async function giveAndWaitForTurn(c: Conversation, give: () => Promise<void>, notTaken: string): Promise<void> {
    let done!: () => void;
    let timer!: NodeJS.Timeout;
    const accepted = new Promise<boolean>((resolve) => {
      done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        c.accepted = c.accepted.filter((f) => f !== done);
        resolve(false);
      }, acceptWindowMs);
      c.accepted.push(done);
    });
    try {
      await give();
    } catch (error) {
      clearTimeout(timer);
      c.accepted = c.accepted.filter((f) => f !== done);
      throw error;
    }
    if (!(await accepted)) throw new Error(`${notTaken} within ${acceptWindowMs / 1000} s of the message`);
  }

  function sidecarConnected(): boolean {
    return sidecarPolls.length > 0 || Date.now() - sidecarSeenAt < SIDECAR_SEEN_MS;
  }

  /** Give a message to an App conversation through the sidecar; resolves once agentapi took it. */
  function sendThroughSidecar(conversationId: string, text: string): Promise<void> {
    if (!sidecarConnected()) {
      return Promise.reject(new Error(`Relay's Antigravity sidecar is not connected. ${SIDECAR_SETUP_HINT}`));
    }
    return new Promise((resolve, reject) => {
      const job: OpenJob = {
        id: randomUUID(),
        conversationId,
        text,
        settle(error) {
          clearTimeout(timer);
          sidecarTaken.delete(job.id);
          const queued = sidecarQueue.indexOf(job);
          if (queued !== -1) sidecarQueue.splice(queued, 1);
          if (error) reject(error);
          else resolve();
        },
      };
      const timer = setTimeout(
        () => job.settle(new Error(`Relay's Antigravity sidecar did not answer within ${sidecarAnswerMs / 1000} s. ${SIDECAR_SETUP_HINT}`)),
        sidecarAnswerMs,
      );
      const poll = sidecarPolls.shift();
      if (poll) poll(job);
      else sidecarQueue.push(job);
    });
  }

  /** Send what waited while the conversation was busy as one new turn; it just stopped, so no agy dialog can be open. */
  function sendMailbox(id: string, c: Conversation): void {
    if (c.mailbox.length === 0 || (!c.app && c.terminal === undefined)) return;
    const waiting = c.mailbox.splice(0);
    const text = waiting.map((m) => m.text).join("\n\n");
    const terminal = c.terminal;
    // After the hook's answer is on its way: agy queues typed input while it finishes the hook.
    setImmediate(() => {
      const sent = c.app ? sendThroughSidecar(id, text) : desktop.itermWrite(terminal!, text);
      sent.catch((error: Error) => {
        c.mailbox.unshift(...waiting);
        const where = c.app ? `App conversation ${id}` : `iTerm2 session ${terminal}`;
        process.stderr.write(`antigravity: could not send queued messages to ${where}: ${error.message}\n`);
      });
    });
  }

  return {
    async handleHook(event, payload, terminal) {
      const id = payload.conversationId;
      if (typeof id !== "string" || id === "") throw new Error(`Hook ${event} carries no conversationId`);
      const c = conversation(id);
      if (fromApp(payload)) c.app = true;
      if (terminal) c.terminal = terminal.slice(terminal.indexOf(":") + 1);
      switch (event) {
        case "PreToolUse": {
          c.phase = "tool";
          const sessionId = registeredSessionId(payload);
          if (sessionId !== undefined) conversationOf.set(sessionId, id);
          // No opinion: Antigravity's own permission rules decide.
          return { decision: "allow" };
        }
        case "PreInvocation": {
          c.phase = "model";
          for (const done of c.accepted.splice(0)) done();
          // Injected steps show as user messages before this model call: urgent ones steer the running turn.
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
          // fullyIdle is false while the conversation still has work of its own after this turn: it is not idle yet.
          if (payload.fullyIdle === false) {
            c.phase = "model";
          } else {
            c.phase = "idle";
            c.stoppedAt = new Date();
            sendMailbox(id, c);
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
          if (id === undefined || c === undefined) {
            throw new Error(
              `No Antigravity conversation is linked to ${sessionId}: Relay learns it from the Antigravity hooks when the session registers. ` +
                "Install the hooks (each event runs `relay hook antigravity <event>`; see `relay doctor`), then register again from Antigravity.",
            );
          }
          const text = `${relayHeader(from)}\n\n${message}`;
          if (c.app) {
            // The App queues a message for a busy conversation until its turn ends; urgent ones steer the turn instead.
            if (c.phase !== "idle" && urgent) {
              c.mailbox.push({ text, inject: true });
              return;
            }
            if (c.phase !== "idle") return sendThroughSidecar(id, text);
            return giveAndWaitForTurn(c, () => sendThroughSidecar(id, text), `Antigravity App conversation ${id} did not start a turn`);
          }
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
          const terminal = c.terminal;
          return giveAndWaitForTurn(c, () => desktop.itermWrite(terminal, text), `Antigravity session ${sessionId} did not start a turn`);
        },
      };
    },

    nextSidecarJob(waitMs, signal) {
      sidecarSeenAt = Date.now();
      const take = (job: OpenJob): SidecarJob => {
        sidecarSeenAt = Date.now();
        sidecarTaken.set(job.id, job);
        return { id: job.id, conversationId: job.conversationId, text: job.text };
      };
      const queued = sidecarQueue.shift();
      if (queued) return Promise.resolve(take(queued));
      return new Promise((resolve) => {
        const end = (job?: OpenJob) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const index = sidecarPolls.indexOf(poll);
          if (index !== -1) sidecarPolls.splice(index, 1);
          sidecarSeenAt = Date.now();
          resolve(job ? take(job) : undefined);
        };
        const poll = (job: OpenJob) => end(job);
        const onAbort = () => end();
        const timer = setTimeout(() => end(), waitMs);
        signal?.addEventListener("abort", onAbort);
        sidecarPolls.push(poll);
      });
    },

    sidecarResult(id, error) {
      const job = sidecarTaken.get(id);
      if (!job) return false;
      job.settle(error === undefined ? undefined : new Error(`agentapi send-message failed for App conversation ${job.conversationId}: ${error}`));
      return true;
    },
  };
}
