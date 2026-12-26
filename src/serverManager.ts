import * as cp from "child_process";
import { TrykeClient } from "./client";
import { TrykeConfig } from "./config";
import { log, logServer } from "./log";
import { resolveVariables } from "./resolveVariables";

// How long to wait for the initial `ping` response after spawning. The
// server answers only after its worker pool is warm and initial discovery
// has run, which can take a while on a cold interpreter / large project.
const READY_TIMEOUT_MS = 30_000;

// After asking the server to exit (EOF on its stdin), how long to wait for
// a voluntary exit before escalating to SIGTERM.
const SHUTDOWN_GRACE_MS = 3_000;

// State of the spawned tryke server process. The server speaks JSON-RPC
// over its own stdio, so the process and the client are one unit: exactly
// one session exists per server, owned here and shared by every runner.
// Encoded as a discriminated union so every transition is explicit; the
// previous shape was a single `let serverProcess: ChildProcess | undefined`
// mutated from several places, which made races hard to reason about —
// e.g. two `ensureServer` calls landing in the same tick both saw
// `undefined` and both spawned.
export type ServerState =
  | { kind: "idle" }
  | {
      kind: "starting";
      proc: cp.ChildProcess;
      client: TrykeClient;
      ready: Promise<TrykeClient>;
    }
  | { kind: "running"; proc: cp.ChildProcess; client: TrykeClient }
  | { kind: "stopping"; proc: cp.ChildProcess };

let state: ServerState = { kind: "idle" };
let spawnProcess = cp.spawn;

function transition(next: ServerState): void {
  log("server: state", state.kind, "→", next.kind);
  state = next;
}

// Read the module state as its full union type. Written as a function so TS
// uses the declared return type rather than narrowing to whatever variant an
// earlier control-flow check proved — across an `await`, `transition()` can
// have moved us to a different variant under us.
function currentState(): ServerState {
  return state;
}

// Test-only accessors. Production callers should go through `hasActiveServer`.
export function _getStateForTesting(): ServerState {
  return state;
}
export function _setStateForTesting(next: ServerState): void {
  state = next;
}
export function _setSpawnForTesting(spawn: typeof cp.spawn | undefined): void {
  spawnProcess = spawn ?? cp.spawn;
}

export function buildServerArgs(
  config: TrykeConfig,
  workspaceRoot: string,
): string[] {
  const args = ["server", "--root", workspaceRoot];
  if (config.python !== null && config.python !== "") {
    args.push("--python", resolveVariables(config.python, workspaceRoot));
  }
  if (config.workers !== null) {
    args.push("--workers", String(config.workers));
  }
  return args;
}

/**
 * Ensure a server child is running and return the shared client bound to
 * its stdio. The server is always a child of this extension host — stdio
 * is a single private session, so there is no such thing as attaching to
 * a foreign server anymore.
 */
export async function ensureServer(
  config: TrykeConfig,
  workspaceRoot: string,
): Promise<TrykeClient> {
  for (;;) {
    if (state.kind === "running") {
      return state.client;
    }

    // Concurrent ensureServer calls piggy-back on the in-flight start rather
    // than spawning a second process.
    if (state.kind === "starting") {
      log("server: ensureServer awaiting in-flight start");
      return state.ready;
    }

    if (state.kind === "idle") {
      break;
    }

    // A stop is in flight (stdin half-closed, SIGTERM escalation pending).
    // Recheck the complete state machine after the wait: another caller may
    // already have claimed `idle` and started the replacement while this
    // caller was suspended.
    const stoppingProc = state.proc;
    log("server: ensureServer waiting for in-flight stop to finish");
    await waitForExit(stoppingProc);
    const afterStop = currentState();
    if (
      afterStop.kind === "stopping" &&
      afterStop.proc === stoppingProc &&
      stoppingProc.exitCode !== null
    ) {
      transition({ kind: "idle" });
    }
  }

  // Pass `--root` AND set `cwd` to the workspace. tryke writes its discovery
  // cache to `<root>/.tryke/cache/discovery-v1.bin` and falls back to cwd
  // when `--root` isn't passed; on macOS the extension host's cwd is often
  // `/`, which is read-only, so the cache write fails and discovery has to
  // start from scratch on every server restart.
  const spawnArgs = buildServerArgs(config, workspaceRoot);
  // Map `tryke.server.logLevel` to `TRYKE_LOG=<level>`. Unlike `RUST_LOG`,
  // this propagates to the spawned python workers too, so worker stderr
  // shows up in the same output panel as the rust runtime's logs.
  const trykeLog = config.server.logLevel;
  log(
    "server: spawning",
    config.command,
    spawnArgs.join(" "),
    "in",
    workspaceRoot,
    "TRYKE_LOG=" + trykeLog,
  );

  // stdin/stdout are the RPC session — the extension owns them for the
  // life of the process. Only stderr carries human-readable logs now.
  const proc = spawnProcess(config.command, spawnArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: workspaceRoot,
    env: { ...process.env, TRYKE_LOG: trykeLog },
  });
  // Don't let the child keep the extension host's event loop alive during
  // shutdown: `deactivate()` calls `stopServer()` but can't await the exit,
  // so if the server doesn't die immediately its handles could block the host
  // from settling. `unref()` the process handle AND each piped stdio socket
  // (unref'ing the ChildProcess alone leaves stdin/stdout/stderr ref'd). The
  // streams stay fully usable while the host is running — the host's own
  // handles keep the loop alive — they just no longer hold it open on their
  // own during teardown.
  proc.unref();
  // Piped child stdio are Sockets with .unref() at runtime, but the
  // Writable/Readable stream types don't declare it — narrow structurally.
  const unrefStream = (s: unknown): void => {
    (s as { unref?: () => void } | null | undefined)?.unref?.();
  };
  unrefStream(proc.stdin);
  unrefStream(proc.stdout);
  unrefStream(proc.stderr);

  pipeToServerChannel(proc.stderr);

  logServer(`--- server starting: ${config.command} ${spawnArgs.join(" ")} (pid ${proc.pid}) ---`);
  log("server: spawned pid", proc.pid);

  const client = new TrykeClient();
  client.attach(proc.stdin, proc.stdout);

  proc.on("error", (err) => {
    log("server: spawn error:", err.message);
    logServer(`--- server spawn error: ${err.message} ---`);
    if (currentProc() === proc) {
      client.disconnect();
      transition({ kind: "idle" });
    }
  });

  proc.on("exit", (code, signal) => {
    log("server: exited code =", code, "signal =", signal);
    logServer(`--- server exited code=${code} signal=${signal} ---`);
    // Reject anything still in flight — the session died with the process.
    client.disconnect();
    if (currentProc() === proc) {
      transition({ kind: "idle" });
    }
  });

  const ready = waitForReady(client);
  transition({ kind: "starting", proc, client, ready });

  try {
    await ready;
  } catch (err) {
    // Readiness failed (ping timeout, or the child crashed during startup).
    // If we still own this proc, tear it down through the normal stop path:
    // stopServer() disconnects the client (rejecting the in-flight ping),
    // moves us to `stopping` so a concurrent ensureServer waits for this child
    // instead of spawning a second one, and runs the bounded
    // EOF→SIGTERM→SIGKILL escalation via waitForExit. If the exit handler
    // already fired (crash), it disconnected the client and set us idle —
    // nothing left to tear down.
    if (currentProc() === proc) {
      stopServer();
    }
    throw err;
  }

  // Handlers (exit/error) or a concurrent stop can have transitioned us during
  // the await. Re-read the module state through an explicit `ServerState`
  // annotation so TS doesn't narrow it to the pre-await snapshot.
  const after = currentState();
  if (after.kind === "starting" && after.proc === proc) {
    transition({ kind: "running", proc, client });
    return client;
  }
  // We no longer own this proc — the child crashed during readiness, or a
  // concurrent stop/restart superseded this start. The client may already be
  // disconnected, so don't hand back a dead session; fail so the caller
  // doesn't adopt it.
  throw new Error("tryke server was superseded before it became ready");
}

/**
 * Ask the server to shut down. EOF on its stdin is the protocol's
 * shutdown signal; SIGTERM is the escalation for a server that doesn't
 * exit within the grace window.
 */
export function stopServer(): void {
  if (state.kind === "running" || state.kind === "starting") {
    const { proc, client } = state;
    log("server: stopping pid", proc.pid);
    transition({ kind: "stopping", proc });
    // disconnect() half-closes the server's stdin — the LSP-style
    // shutdown signal — after flushing any queued frame.
    client.disconnect();
    const escalate = setTimeout(() => {
      if (proc.exitCode === null && !proc.killed) {
        log("server: pid", proc.pid, "still alive after EOF — sending SIGTERM");
        proc.kill("SIGTERM");
      }
    }, SHUTDOWN_GRACE_MS);
    // Don't let the escalation timer hold the process open.
    escalate.unref();
    proc.once("exit", () => clearTimeout(escalate));
  }
}

/**
 * Stop the server and resolve once the process has actually exited (or
 * the wait times out). Used by the stop/restart commands so a follow-up
 * `ensureServer` doesn't race the dying process. With `client`, does
 * nothing unless that is still the running server's session, so a late
 * caller can't stop the server that replaced it.
 */
export async function stopServerAndWait(client?: object): Promise<void> {
  if (client && !(state.kind === "running" && state.client === client)) {
    return;
  }
  const proc = currentProc();
  stopServer();
  if (proc) {
    await waitForExit(proc);
  }
}

// Resolve once `proc` has exited, or after the shutdown grace window plus
// a margin — so a wedged child that ignores both EOF and SIGTERM can't
// hang the caller forever. On timeout we SIGKILL best-effort before
// resolving: `ensureServer` proceeds to spawn a fresh child once this
// returns, so without the kill a server that ignored EOF *and* SIGTERM
// would be orphaned alongside the new one.
function waitForExit(proc: cp.ChildProcess): Promise<void> {
  if (proc.exitCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      log("server: pid", proc.pid, "ignored EOF and SIGTERM — sending SIGKILL");
      try {
        proc.kill("SIGKILL");
      } catch (err) {
        log("server: SIGKILL for pid", proc.pid, "failed —", err instanceof Error ? err.message : String(err));
      }
      // Preserve the existing bounded-wait contract. Once SIGKILL has been
      // attempted, release ownership so callers can start a replacement; the
      // old process's eventual exit handler cannot disturb that new state.
      if (currentProc() === proc) {
        transition({ kind: "idle" });
      }
      resolve();
    }, SHUTDOWN_GRACE_MS + 2_000);
    timeout.unref();
    proc.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

/**
 * True iff the extension currently tracks a live server child process.
 *
 * With the stdio transport the extension is the only possible client, so
 * this is authoritative — there is no foreign-server case anymore.
 */
export function hasActiveServer(): boolean {
  return state.kind === "starting" || state.kind === "running";
}

function currentProc(): cp.ChildProcess | undefined {
  if (state.kind === "starting" || state.kind === "running" || state.kind === "stopping") {
    return state.proc;
  }
  return undefined;
}

// A single `ping` request doubles as the readiness probe: the server
// reads requests as soon as it starts but only responds once its worker
// pool is warm and initial discovery has completed, so the response IS
// the ready signal — no polling loop needed on a same-process pipe.
async function waitForReady(client: TrykeClient): Promise<TrykeClient> {
  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    const t = setTimeout(
      () => reject(new Error("Timed out waiting for tryke server to start")),
      READY_TIMEOUT_MS,
    );
    t.unref();
    timer = t;
  });
  try {
    await Promise.race([client.request("ping").then(() => client.initialize()), timeout]);
    log("server: ready after", Date.now() - start, "ms");
    return client;
  } finally {
    clearTimeout(timer);
  }
}

function pipeToServerChannel(stream: NodeJS.ReadableStream | null): void {
  if (!stream) {
    return;
  }
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      logServer(line);
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      logServer(buffer);
      buffer = "";
    }
  });
}
