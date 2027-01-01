import * as vscode from "vscode";
import * as crypto from "crypto";
import { TrykeConfig } from "./config";
import { RunParams } from "./types";
import {
  DebugReadyParams,
  DebugReadyParamsSchema,
  RunStartParamsSchema,
  TestCompleteParamsSchema,
  RunCompleteParamsSchema,
} from "./schema";
import { reportResult } from "./resultMapper";
import { assertionGutter } from "./assertionGutter";
import { TrykeClient } from "./client";
import { ensureServer, stopServer, stopServerAndWait } from "./serverManager";
import { buildTestId } from "./testId";
import { log } from "./log";

// How long to wait for the server's `run_complete` notification after the
// `run` RPC response has come back. The server flushes the response before
// it broadcasts its tail of `test_complete` and `run_complete` notifications,
// so resolving on the response alone calls `testRun.end()` before per-test
// outcomes arrive ("did not record any output" in the panel). 2s is well
// above any normal flush latency on a healthy connection; if it hits, the
// server has almost certainly crashed mid-run and this is the recovery path.
const RUN_COMPLETE_GRACE_MS = 2000;

// The server answers `cancel` before it stops the run, so one that takes this
// long is stuck. Same limit as neotest-tryke.
const CANCEL_TIMEOUT_MS = 2000;

function generateRunId(): string {
  return `vscode-${crypto.randomUUID()}`;
}

// The minimal client surface dispatchRun needs. TrykeClient implements this;
// tests pass an in-memory fake to drive the dispatcher without a real
// server process.
export interface DispatchClient {
  readonly supportsCancel: boolean;
  onNotification(method: string, handler: (params: unknown) => void): void;
  offNotification(method: string, handler: (params: unknown) => void): void;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface DispatchOptions {
  // How to cancel on a server that cannot cancel one run (tryke <= 0.0.30) or
  // does not answer: tear down the shared stdio session. The session is shared
  // by every run and watch session on this server, so only a one-off run may
  // opt in — a watch-mode dispatch must resolve WITHOUT stopping the server,
  // or cancelling one run would kill every other run and the watch session
  // sharing it.
  stopServerOnCancel: boolean;
  // Makes this a debug run. Called when a worker is waiting for a debugger;
  // the run is cancelled if this rejects.
  onDebugReady?: (ready: DebugReadyParams) => Promise<void>;
}

/** The shared server's client, once the server can accept a new run. */
export async function ensureServerForRun(
  config: TrykeConfig,
  workspaceRoot: string,
): Promise<TrykeClient> {
  // A server that is ignoring a cancel is about to be replaced.
  await pendingCancel;
  return ensureServer(config, workspaceRoot);
}

export async function runServer(
  request: vscode.TestRunRequest,
  testRun: vscode.TestRun,
  testMap: Map<string, vscode.TestItem>,
  config: TrykeConfig,
  workspaceRoot: string,
  token: vscode.CancellationToken,
): Promise<void> {
  // The server speaks JSON-RPC over its own stdio, so every run shares
  // the one session owned by serverManager. Per-run isolation comes from
  // run_id filtering in dispatchRun, not from per-run connections.
  const client = await ensureServerForRun(config, workspaceRoot);
  // One-off run: cancelling it must stop the server-side run even when that
  // takes the whole server down.
  await dispatchRun(client, request, testRun, testMap, config, workspaceRoot, token, {
    stopServerOnCancel: true,
  });
}

/** Run tests using an existing persistent client (for watch mode). */
export async function runServerWithClient(
  client: DispatchClient,
  request: vscode.TestRunRequest,
  testRun: vscode.TestRun,
  testMap: Map<string, vscode.TestItem>,
  config: TrykeConfig,
  workspaceRoot: string,
  token: vscode.CancellationToken,
): Promise<void> {
  // The persistent client's notification handlers are owned by `dispatchRun`
  // — it registers a fresh set per call and removes them itself once the
  // run is fully drained. Don't clear here: doing so would race a trailing
  // `test_complete` that's still in flight on the wire when the previous
  // run resolved, dropping it before the next handler set is installed.
  //
  // Watch mode shares one persistent session across the whole session's life,
  // so a cancelled rerun must NOT stop the server.
  await dispatchRun(client, request, testRun, testMap, config, workspaceRoot, token, {
    stopServerOnCancel: false,
  });
}

// The latest cancel; settles once the server has answered it or is gone.
let pendingCancel: Promise<void> = Promise.resolve();

async function cancelRun(
  client: DispatchClient,
  runId: string,
  stopServerIfStuck: boolean,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${CANCEL_TIMEOUT_MS} ms`)),
      CANCEL_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([client.request("cancel", { run_id: runId }), timeout]);
  } catch (err) {
    log("server: cancel failed —", err instanceof Error ? err.message : String(err));
    if (stopServerIfStuck) {
      // Waiting is what escalates to SIGKILL, which a frozen server needs.
      await stopServerAndWait(client);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchRun(
  client: DispatchClient,
  request: vscode.TestRunRequest,
  testRun: vscode.TestRun,
  testMap: Map<string, vscode.TestItem>,
  config: TrykeConfig,
  workspaceRoot: string,
  token: vscode.CancellationToken,
  opts: DispatchOptions = { stopServerOnCancel: false },
): Promise<void> {
  const runId = generateRunId();
  log("server: dispatching run with run_id", runId);

  // Notifications are filtered by run_id so a concurrent run on the same
  // server can't pollute our results. Save handler refs as named consts so
  // we can offNotification them in the finally — without that, every
  // watch-mode rerun on a persistent client would leave another set of
  // handlers attached, and the next run would process each notification
  // against a growing list of (mostly inert) closures.
  const onRunStart = (params: unknown): void => {
    const parsed = RunStartParamsSchema.safeParse(params);
    if (!parsed.success) {
      log("server: dropping malformed run_start:", parsed.error.message);
      return;
    }
    const { run_id, tests } = parsed.data;
    if (run_id !== runId) {
      return;
    }
    for (const test of tests) {
      const testId = buildTestId(test, workspaceRoot);
      const testItem = testMap.get(testId);
      if (testItem) {
        testRun.started(testItem);
        assertionGutter().clearTest(testItem);
      }
    }
  };

  const onTestComplete = (params: unknown): void => {
    const parsed = TestCompleteParamsSchema.safeParse(params);
    if (!parsed.success) {
      log("server: dropping malformed test_complete:", parsed.error.message);
      return;
    }
    const { run_id, result } = parsed.data;
    if (run_id !== runId) {
      return;
    }
    const testId = buildTestId(result.test, workspaceRoot);
    const testItem = testMap.get(testId);
    if (testItem) {
      reportResult(testRun, testItem, result, workspaceRoot);
      assertionGutter().record(testItem, result, workspaceRoot);
    }
  };

  // See RUN_COMPLETE_GRACE_MS at module top for why we wait at all.
  let runCompleteSeen = false;
  let runCompleteResolve: (() => void) | undefined;
  const runCompletePromise = new Promise<void>((res) => {
    runCompleteResolve = res;
  });
  const onRunComplete = (params: unknown): void => {
    const parsed = RunCompleteParamsSchema.safeParse(params);
    if (!parsed.success) {
      log("server: dropping malformed run_complete:", parsed.error.message);
      return;
    }
    const { run_id } = parsed.data;
    // Treat `null` (from a Rust Option emitted without skip) the same as
    // `undefined` (truly absent) — both mean "untagged broadcast", which
    // older servers and notifications without an originating run still
    // emit. Either way: accept rather than drop on a per-run filter.
    if (run_id !== undefined && run_id !== null && run_id !== runId) {
      return;
    }
    runCompleteSeen = true;
    runCompleteResolve?.();
  };

  const { onDebugReady: attachDebugger } = opts;
  let attachFailed: ((err: unknown) => void) | undefined;
  const onDebugReady = (params: unknown): void => {
    const owner = DebugReadyParamsSchema.pick({ run_id: true }).safeParse(params);
    if (owner.success && owner.data.run_id !== runId) {
      return;
    }
    const parsed = DebugReadyParamsSchema.safeParse(params);
    if (!parsed.success) {
      // The worker waits until something attaches, so this can't be skipped.
      log("server: malformed debug_ready:", parsed.error.message);
      attachFailed?.(new Error("Tryke sent an unexpected debug_ready message"));
      return;
    }
    attachDebugger?.(parsed.data).catch((err: unknown) => attachFailed?.(err));
  };

  client.onNotification("run_start", onRunStart);
  client.onNotification("test_complete", onTestComplete);
  client.onNotification("run_complete", onRunComplete);
  if (attachDebugger) {
    client.onNotification("debug_ready", onDebugReady);
  }

  // Hoisted so the finally can dispose it on every exit path (success,
  // error, cancel). In watch mode the same token is shared across every
  // rerun, so a subscription disposed only on cancellation would leak one
  // handler per run.
  let cancelSub: vscode.Disposable | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const cancel = (): void => {
        if (client.supportsCancel) {
          pendingCancel = cancelRun(client, runId, opts.stopServerOnCancel);
        } else if (opts.stopServerOnCancel) {
          // serverManager moves to `stopping` before disconnecting, so the
          // next ensureServer waits for this child and starts a clean one.
          stopServer();
        }
      };
      cancelSub = token.onCancellationRequested(() => {
        cancel();
        resolve();
      });
      attachFailed = (err): void => {
        cancel();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      // Already cancelled before we even dispatched — don't start a
      // server-side run the caller has already abandoned.
      if (token.isCancellationRequested) {
        resolve();
        return;
      }

      const params = buildRunParams(request, config, runId);
      if (attachDebugger) {
        params.debug = true;
      }
      client.request("run", params).then(async () => {
        if (!runCompleteSeen) {
          await Promise.race([
            runCompletePromise,
            new Promise<void>((res) => setTimeout(res, RUN_COMPLETE_GRACE_MS)),
          ]);
        }
        resolve();
      }, reject);
    });
  } finally {
    cancelSub?.dispose();
    client.offNotification("run_start", onRunStart);
    client.offNotification("test_complete", onTestComplete);
    client.offNotification("run_complete", onRunComplete);
    client.offNotification("debug_ready", onDebugReady);
  }
}

export function buildRunParams(
  request: vscode.TestRunRequest,
  config: TrykeConfig,
  runId: string,
): RunParams {
  const params: RunParams = { run_id: runId };

  if (config.markers !== null) {
    params.markers = config.markers;
  }

  if (request.include === undefined || request.include.length === 0) {
    return params;
  }

  const tests: string[] = [];
  const paths: string[] = [];

  for (const item of request.include) {
    if (item.children.size > 0 && !item.id.includes("::")) {
      // File-level item — id is already a relative path
      paths.push(item.id);
    } else if (item.children.size > 0) {
      // Group/namespace item: collect leaf test IDs
      collectLeafServerIds(item, tests);
    } else {
      // Individual test — send as tryke test ID (file::name, no groups)
      const parts = item.id.split("::");
      tests.push(`${parts[0]}::${parts[parts.length - 1]}`);
    }
  }

  if (tests.length > 0) {
    params.tests = tests;
  }
  if (paths.length > 0) {
    params.paths = paths;
  }
  return params;
}

export function collectLeafServerIds(item: vscode.TestItem, ids: string[]): void {
  if (item.children.size === 0) {
    // Strip groups: send file::name (tryke's expected ID format)
    const parts = item.id.split("::");
    ids.push(`${parts[0]}::${parts[parts.length - 1]}`);
  } else {
    item.children.forEach((child) => collectLeafServerIds(child, ids));
  }
}
