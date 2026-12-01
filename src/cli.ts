import { checkSetup, knownProviders, macDesktop, startupSetupFailures, type SetupCheck } from "./connections.ts";
import { startBridgeHttpServer } from "./http-bridge-server.ts";
import { execFile } from "node:child_process";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";

function readOptionalOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function formatSetup(provider: string, checks: SetupCheck[]): string {
  const lines = checks.map((c) => {
    const mark = c.ok === true ? "ok  " : c.ok === false ? "FAIL" : "?   ";
    return `  ${mark} ${c.name}${c.ok === true ? "" : `\n       fix: ${c.fix}`}`;
  });
  return [`${provider}:`, ...(lines.length ? lines : ["  (no requirements)"])].join("\n");
}

/** Check every provider's requirements on this machine and print how to fix what is missing. */
async function doctor(): Promise<void> {
  let failed = false;
  for (const provider of knownProviders()) {
    const checks = await checkSetup(provider, macDesktop);
    if (checks.some((c) => c.ok === false)) failed = true;
    process.stdout.write(`${formatSetup(provider, checks)}\n`);
  }
  if (failed) process.exitCode = 1;
}

async function serve(args: string[]): Promise<void> {
  const host = readOptionalOption(args, "--host") ?? "0.0.0.0";
  const advertise = readOptionalOption(args, "--advertise");
  const portText = readOptionalOption(args, "--port") ?? "8765";
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${portText}`);
  }
  const bridge = await startBridgeHttpServer({ host, port, advertise });
  process.stdout.write(
    `${JSON.stringify({ url: bridge.url.toString(), advertise: `${bridge.advertise.host}:${bridge.advertise.port}` })}\n`,
  );
  // Real setup failures are reported at startup so nobody discovers them at delivery time.
  for (const { provider, failed } of await startupSetupFailures(macDesktop)) {
    process.stderr.write(`setup: ${formatSetup(provider, failed)}\n`);
  }

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await bridge.close();
}

function adminUrl(args: string[]): URL {
  const base = readOptionalOption(args, "--url") ?? "http://127.0.0.1:8765";
  return new URL("/admin/state", base);
}

async function callAdmin(url: URL, method: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { method });
  } catch (error) {
    throw new Error(`Relay is not reachable at ${url.origin}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`Relay answered ${response.status} for ${method} ${url.pathname}`);
  return response.json();
}

/** Print the running server's registrations, bindings, connections and waiting sends. */
async function status(args: string[]): Promise<void> {
  const state = await callAdmin(adminUrl(args), "GET");
  process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
}

/** Drop every registration and binding on the running server; waiting sends get an error. */
async function clear(args: string[]): Promise<void> {
  const result = await callAdmin(adminUrl(args), "DELETE");
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

/** agy's own behaviour when a hook gives no opinion; used when Relay cannot answer. */
const HOOK_DEFAULTS: Record<string, object> = { PreToolUse: { decision: "allow" }, Stop: { decision: "stop" } };

/** Forward one agy hook event (payload on stdin) to Relay and print Relay's answer for agy. */
async function hook(args: string[]): Promise<void> {
  const [provider, event] = args;
  if (provider !== "antigravity" || !event || event.startsWith("--")) throw new Error(`Usage: relay hook antigravity <event>\n${USAGE}`);
  const url = new URL("/hooks/antigravity", readOptionalOption(args, "--url") ?? "http://127.0.0.1:8765");
  try {
    const payload: unknown = JSON.parse(await text(process.stdin));
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, payload, terminal: process.env.ITERM_SESSION_ID }),
    });
    if (!response.ok) throw new Error(`Relay answered ${response.status}: ${await response.text()}`);
    process.stdout.write(`${JSON.stringify(await response.json())}\n`);
  } catch (error) {
    // A hook that fails would break agy; agy goes on as without the hook, and the warning says why.
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`relay hook antigravity ${event}: ${message} (${url.origin}); agy continues without Relay\n`);
    process.stdout.write(`${JSON.stringify(HOOK_DEFAULTS[event] ?? {})}\n`);
  }
}

/** Run inside the Antigravity App as a sidecar: hand each message for an App conversation to agentapi. */
async function sidecar(args: string[]): Promise<void> {
  if (args[0] !== "antigravity") throw new Error(`Usage: relay sidecar antigravity\n${USAGE}`);
  const base = readOptionalOption(args, "--url") ?? "http://127.0.0.1:8765";
  const next = new URL("/sidecar/antigravity/next?wait=25000", base);
  const result = new URL("/sidecar/antigravity/result", base);
  const run = promisify(execFile);
  process.stderr.write(`relay sidecar antigravity: polling ${next.origin}\n`);
  for (;;) {
    let job: { id: string; conversationId: string; text: string } | undefined;
    try {
      const response = await fetch(next);
      if (response.status === 204) continue;
      if (!response.ok) throw new Error(`Relay answered ${response.status}: ${await response.text()}`);
      job = (await response.json()) as { id: string; conversationId: string; text: string };
    } catch (error) {
      // Relay may be restarting; the App keeps this process running, so try again soon.
      process.stderr.write(`relay sidecar antigravity: ${error instanceof Error ? error.message : String(error)}\n`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    // agentapi prints {"response": ...} when it took the message and {"error": "..."} when not.
    const failureOf = (stdout: string): string | undefined => {
      try {
        const answer = JSON.parse(stdout) as { error?: unknown; response?: unknown };
        if (answer.error !== undefined) return String(answer.error);
        return answer.response === undefined ? `unexpected output: ${stdout.trim()}` : undefined;
      } catch {
        return `unexpected output: ${stdout.trim()}`;
      }
    };
    let failure: string | undefined;
    try {
      // `--` keeps a message that starts with a dash from being read as an option.
      const { stdout } = await run("agentapi", ["send-message", "--", job.conversationId, job.text], { timeout: 10_000 });
      failure = failureOf(stdout);
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
      if (e.code === "ENOENT") failure = "agentapi not found on PATH; run this command as the App's sidecar";
      else if (e.killed) failure = "agentapi did not finish within 10 s";
      else failure = (e.stdout?.trim() ? failureOf(e.stdout) : undefined) ?? (e.stderr?.trim() || `agentapi exited with code ${String(e.code)}`);
    }
    try {
      const response = await fetch(result, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: job.id, ...(failure === undefined ? {} : { error: failure }) }),
      });
      if (!response.ok) throw new Error(`Relay answered ${response.status}: ${await response.text()}`);
    } catch (error) {
      process.stderr.write(`relay sidecar antigravity: could not report job ${job.id}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

const USAGE = `Usage:
  relay serve  [--host 0.0.0.0] [--port 8765] [--advertise <host[:port]>]
                                                  start the relay server; tokens carry the advertised
                                                  address (default: this machine's LAN address)
  relay doctor                                    check each provider's requirements on this machine
  relay status [--url http://127.0.0.1:8765]      show registrations, bindings, connections, waiting sends
  relay clear  [--url http://127.0.0.1:8765]      remove all registrations and bindings
  relay hook antigravity <event> [--url http://127.0.0.1:8765]
                                                  Antigravity hook command: forward the event on stdin to Relay
  relay sidecar antigravity [--url http://127.0.0.1:8765]
                                                  Antigravity App sidecar: deliver Relay messages with agentapi`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "serve":
      return serve(args);
    case "status":
      return status(args);
    case "clear":
      return clear(args);
    case "doctor":
      return doctor();
    case "hook":
      return hook(args);
    case "sidecar":
      return sidecar(args);
    default:
      throw new Error(`Unknown command: ${command ?? ""}\n${USAGE}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
