import * as assert from "assert";
import * as vscode from "vscode";
import {
  buildRunParams,
  collectLeafServerIds,
  dispatchRun,
  DispatchClient,
} from "../serverRunner";
import {
  _setStateForTesting,
} from "../serverManager";
import type { TrykeConfig } from "../config";

function defaultConfig(overrides: Partial<TrykeConfig> = {}): TrykeConfig {
  return {
    command: "tryke",
    python: null,
    mode: "direct",
    server: { logLevel: "info" },
    workers: null,
    failFast: false,
    maxfail: null,
    dist: null,
    markers: null,
    changed: "off",
    baseBranch: null,
    args: [],
    ...overrides,
  };
}

interface ChildBag {
  size: number;
  forEach: (cb: (child: vscode.TestItem) => void) => void;
}
function bag(items: vscode.TestItem[]): ChildBag {
  return { size: items.length, forEach: (cb) => items.forEach(cb) };
}
function item(id: string, children: vscode.TestItem[] = []): vscode.TestItem {
  return {
    id,
    children: bag(children) as unknown as vscode.TestItemCollection,
  } as unknown as vscode.TestItem;
}
function request(include?: vscode.TestItem[]): vscode.TestRunRequest {
  return { include } as unknown as vscode.TestRunRequest;
}

suite("buildRunParams", () => {
  test("baseline: only run_id when nothing is selected", () => {
    const params = buildRunParams(request(), defaultConfig(), "run-1");
    assert.deepStrictEqual(params, { run_id: "run-1" });
  });

  test("markers from config flow through", () => {
    const params = buildRunParams(request(), defaultConfig({ markers: "slow" }), "run-1");
    assert.strictEqual(params.markers, "slow");
  });

  test("file-level selection produces paths only", () => {
    const file = item("tests/a.py", [item("tests/a.py::test_x")]);
    const params = buildRunParams(request([file]), defaultConfig(), "run-1");
    assert.deepStrictEqual(params.paths, ["tests/a.py"]);
    assert.strictEqual(params.tests, undefined);
  });

  test("group-level selection collects leaf server IDs (file::name, no groups)", () => {
    const leafA = item("tests/a.py::math::test_add");
    const leafB = item("tests/a.py::math::test_sub");
    const group = item("tests/a.py::math", [leafA, leafB]);
    const params = buildRunParams(request([group]), defaultConfig(), "run-1");
    assert.deepStrictEqual(params.tests, ["tests/a.py::test_add", "tests/a.py::test_sub"]);
    assert.strictEqual(params.paths, undefined);
  });

  test("leaf-only selection sends file::name regardless of nesting", () => {
    const leaf = item("tests/a.py::outer::inner::test_x");
    const params = buildRunParams(request([leaf]), defaultConfig(), "run-1");
    assert.deepStrictEqual(params.tests, ["tests/a.py::test_x"]);
  });

  test("mixed file + group + leaf populates both arrays", () => {
    const file = item("tests/a.py", [item("tests/a.py::test_x")]);
    const group = item("tests/b.py::g", [item("tests/b.py::g::test_y")]);
    const leaf = item("tests/c.py::test_z");
    const params = buildRunParams(request([file, group, leaf]), defaultConfig(), "run-1");
    assert.deepStrictEqual(params.paths, ["tests/a.py"]);
    assert.deepStrictEqual(params.tests, ["tests/b.py::test_y", "tests/c.py::test_z"]);
  });

  test("run_id is always echoed back", () => {
    const params = buildRunParams(request(), defaultConfig(), "vscode-1234-abcd-1");
    assert.strictEqual(params.run_id, "vscode-1234-abcd-1");
  });
});

suite("collectLeafServerIds", () => {
  test("flattens nested groups onto file::name", () => {
    const leafX = item("tests/a.py::outer::inner::test_x");
    const inner = item("tests/a.py::outer::inner", [leafX]);
    const outer = item("tests/a.py::outer", [inner]);
    const ids: string[] = [];
    collectLeafServerIds(outer, ids);
    assert.deepStrictEqual(ids, ["tests/a.py::test_x"]);
  });

  test("preserves [case_label] suffix on the leaf", () => {
    const leaf = item("tests/cases.py::square[zero]");
    const ids: string[] = [];
    collectLeafServerIds(leaf, ids);
    assert.deepStrictEqual(ids, ["tests/cases.py::square[zero]"]);
  });
});

// Minimal DispatchClient that tracks attached/detached handlers so a test
// can assert dispatchRun cleans up after itself. `request` invokes every
// installed `run_complete` handler before resolving so dispatchRun doesn't
// stall waiting on the broadcast — mirrors the real server's "flush
// notifications, then respond" order from the test's perspective.
class TrackingClient implements DispatchClient {
  supportsCancel = false;
  attached = new Map<string, Set<(p: unknown) => void>>();
  onNotification(method: string, handler: (p: unknown) => void): void {
    let s = this.attached.get(method);
    if (!s) {
      s = new Set();
      this.attached.set(method, s);
    }
    s.add(handler);
  }
  offNotification(method: string, handler: (p: unknown) => void): void {
    this.attached.get(method)?.delete(handler);
  }
  request<T = unknown>(_method: string, params?: unknown): Promise<T> {
    const runId = (params as { run_id: string }).run_id;
    for (const h of this.attached.get("run_complete") ?? []) {
      h({ run_id: runId, summary: { passed: 0, failed: 0, skipped: 0 } });
    }
    return Promise.resolve(undefined as T);
  }
  totalAttached(): number {
    let n = 0;
    for (const s of this.attached.values()) {
      n += s.size;
    }
    return n;
  }
}

suite("dispatchRun handler lifecycle", () => {
  test("removes every notification handler it registered once the run resolves", async () => {
    const client = new TrackingClient();
    const testMap = new Map<string, vscode.TestItem>();
    const testRun = {
      started: () => undefined,
      enqueued: () => undefined,
      passed: () => undefined,
      failed: () => undefined,
      errored: () => undefined,
      skipped: () => undefined,
      appendOutput: () => undefined,
      end: () => undefined,
    } as unknown as vscode.TestRun;
    const token = new vscode.CancellationTokenSource().token;

    await dispatchRun(
      client,
      request(),
      testRun,
      testMap,
      defaultConfig(),
      "/workspace",
      token,
    );

    assert.strictEqual(
      client.totalAttached(),
      0,
      "dispatchRun must offNotification every handler it onNotification'd — " +
        "otherwise a persistent client (watch mode) accumulates stale handlers per rerun",
    );
  });

  test("removes handlers when the run is cancelled before the RPC resolves", async () => {
    // Stub the request so it never resolves on its own — only cancellation
    // will end the run.
    const client = new TrackingClient();
    client.request = <T = unknown>(): Promise<T> => new Promise<T>(() => undefined);

    const tokenSource = new vscode.CancellationTokenSource();
    let disconnected = false;
    const serverProc = {
      pid: 1234,
      exitCode: null,
      killed: false,
      kill: () => true,
      once: () => serverProc,
    } as unknown as import("child_process").ChildProcess;
    _setStateForTesting({
      kind: "running",
      proc: serverProc,
      client: {
        disconnect: () => {
          disconnected = true;
        },
      } as unknown as import("../client").TrykeClient,
    });
    const testRun = {
      started: () => undefined,
      enqueued: () => undefined,
      passed: () => undefined,
      failed: () => undefined,
      errored: () => undefined,
      skipped: () => undefined,
      appendOutput: () => undefined,
      end: () => undefined,
    } as unknown as vscode.TestRun;

    const runP = dispatchRun(
      client,
      request(),
      testRun,
      new Map(),
      defaultConfig(),
      "/workspace",
      tokenSource.token,
      { stopServerOnCancel: true },
    );
    tokenSource.cancel();
    await runP;

    assert.strictEqual(disconnected, true, "cancellation must stop the server-side run");
    assert.strictEqual(client.totalAttached(), 0);
    _setStateForTesting({ kind: "idle" });
  });

  test("watch-mode cancel drops handlers WITHOUT stopping the shared server", async () => {
    // A watch-mode dispatch shares the persistent session with every other run
    // — cancelling it must not tear down the server (which would kill the other
    // runs), only resolve and clean up its own handlers.
    const client = new TrackingClient();
    client.request = <T = unknown>(): Promise<T> => new Promise<T>(() => undefined);

    const tokenSource = new vscode.CancellationTokenSource();
    let disconnected = false;
    const serverProc = {
      pid: 4321,
      exitCode: null,
      killed: false,
      kill: () => true,
      once: () => serverProc,
    } as unknown as import("child_process").ChildProcess;
    _setStateForTesting({
      kind: "running",
      proc: serverProc,
      client: {
        disconnect: () => {
          disconnected = true;
        },
      } as unknown as import("../client").TrykeClient,
    });
    const testRun = {
      started: () => undefined,
      enqueued: () => undefined,
      passed: () => undefined,
      failed: () => undefined,
      errored: () => undefined,
      skipped: () => undefined,
      appendOutput: () => undefined,
      end: () => undefined,
    } as unknown as vscode.TestRun;

    const runP = dispatchRun(
      client,
      request(),
      testRun,
      new Map(),
      defaultConfig(),
      "/workspace",
      tokenSource.token,
      { stopServerOnCancel: false },
    );
    tokenSource.cancel();
    await runP;

    assert.strictEqual(
      disconnected,
      false,
      "watch-mode cancel must NOT stop the shared server",
    );
    assert.strictEqual(client.totalAttached(), 0, "handlers must still be cleaned up");
    _setStateForTesting({ kind: "idle" });
  });

  test("cancels only its own run when the server supports it", async () => {
    const client = new TrackingClient();
    client.supportsCancel = true;
    const sent: { method: string; params: unknown }[] = [];
    client.request = <T = unknown>(method: string, params?: unknown): Promise<T> => {
      sent.push({ method, params });
      return method === "cancel" ? Promise.resolve({} as T) : new Promise<T>(() => undefined);
    };
    const tokenSource = new vscode.CancellationTokenSource();
    let disconnected = false;
    _setStateForTesting({
      kind: "running",
      proc: {} as unknown as import("child_process").ChildProcess,
      client: {
        disconnect: () => {
          disconnected = true;
        },
      } as unknown as import("../client").TrykeClient,
    });

    const runP = dispatchRun(
      client,
      request(),
      {} as unknown as vscode.TestRun,
      new Map(),
      defaultConfig(),
      "/workspace",
      tokenSource.token,
      { stopServerOnCancel: true },
    );
    tokenSource.cancel();
    await runP;
    _setStateForTesting({ kind: "idle" });

    assert.deepStrictEqual(
      sent.map((s) => s.method),
      ["run", "cancel"],
    );
    const [run, cancel] = sent;
    assert.ok(run && cancel);
    assert.deepStrictEqual(cancel.params, { run_id: (run.params as { run_id: string }).run_id });
    assert.strictEqual(disconnected, false, "the server must survive a cancelled run");
  });

  test("a failed cancel does not stop the server that replaced its own", async () => {
    // Restarting the server closes the old session, which rejects the cancel.
    const client = new TrackingClient();
    client.supportsCancel = true;
    client.request = <T = unknown>(method: string): Promise<T> =>
      method === "cancel"
        ? Promise.reject(new Error("Client disconnected"))
        : new Promise<T>(() => undefined);
    const tokenSource = new vscode.CancellationTokenSource();
    let disconnected = false;
    const serverProc = {
      exitCode: null,
      once: () => serverProc,
    } as unknown as import("child_process").ChildProcess;
    _setStateForTesting({
      kind: "running",
      proc: serverProc,
      client: {
        disconnect: () => {
          disconnected = true;
        },
      } as unknown as import("../client").TrykeClient,
    });

    const runP = dispatchRun(
      client,
      request(),
      {} as unknown as vscode.TestRun,
      new Map(),
      defaultConfig(),
      "/workspace",
      tokenSource.token,
      { stopServerOnCancel: true },
    );
    tokenSource.cancel();
    await runP;
    await new Promise((resolve) => setImmediate(resolve));
    _setStateForTesting({ kind: "idle" });

    assert.strictEqual(disconnected, false, "the replacement server must survive");
  });

  test("does not dispatch a run when the token is already cancelled on entry", async () => {
    const client = new TrackingClient();
    let requests = 0;
    client.request = <T = unknown>(): Promise<T> => {
      requests++;
      return new Promise<T>(() => undefined);
    };

    const tokenSource = new vscode.CancellationTokenSource();
    tokenSource.cancel();
    const testRun = {
      started: () => undefined,
      enqueued: () => undefined,
      passed: () => undefined,
      failed: () => undefined,
      errored: () => undefined,
      skipped: () => undefined,
      appendOutput: () => undefined,
      end: () => undefined,
    } as unknown as vscode.TestRun;

    await dispatchRun(
      client,
      request(),
      testRun,
      new Map(),
      defaultConfig(),
      "/workspace",
      tokenSource.token,
    );

    assert.strictEqual(requests, 0, "no run should be sent for an already-cancelled token");
    assert.strictEqual(client.totalAttached(), 0, "handlers must still be cleaned up");
  });
});

suite("dispatchRun debug runs", () => {
  const ready = { adapter: "debugpy", host: "127.0.0.1", port: 5678, pid: 42 };

  // Answers `run` only once the test emits `run_complete`.
  class DebugClient extends TrackingClient {
    override supportsCancel = true;
    sent: { method: string; params: { run_id: string; debug?: true } }[] = [];
    override request<T = unknown>(method: string, params?: unknown): Promise<T> {
      this.sent.push({ method, params: params as { run_id: string; debug?: true } });
      return method === "cancel"
        ? Promise.resolve({} as T)
        : new Promise<T>((resolve) =>
            this.onNotification("run_complete", () => resolve({} as T)),
          );
    }
    emit(method: string, params: unknown): void {
      for (const handler of this.attached.get(method) ?? []) {
        handler(params);
      }
    }
    get runId(): string {
      const [run] = this.sent;
      assert.ok(run);
      return run.params.run_id;
    }
  }

  function debugRun(client: DebugClient, onDebugReady: (r: unknown) => Promise<void>) {
    return dispatchRun(
      client,
      request(),
      {} as unknown as vscode.TestRun,
      new Map(),
      defaultConfig(),
      "/workspace",
      new vscode.CancellationTokenSource().token,
      { stopServerOnCancel: true, onDebugReady },
    );
  }

  test("asks for a debug run and attaches only to its own worker", async () => {
    const client = new DebugClient();
    const attached: unknown[] = [];
    const run = debugRun(client, (r) => {
      attached.push(r);
      return Promise.resolve();
    });
    assert.strictEqual(client.sent[0]?.params.debug, true);
    client.emit("debug_ready", { ...ready, run_id: "someone-else" });
    client.emit("debug_ready", { run_id: "someone-else", port: "malformed" });
    client.emit("debug_ready", { ...ready, run_id: client.runId });
    client.emit("run_complete", { run_id: client.runId });
    await run;
    assert.deepStrictEqual(attached, [{ ...ready, run_id: client.runId }]);
    assert.deepStrictEqual(client.sent.map((s) => s.method), ["run"]);
  });

  for (const [name, params, attach, error] of [
    [
      "attaching fails",
      ready,
      () => Promise.reject(new Error("no debugger")),
      /no debugger/,
    ],
    [
      "debug_ready is malformed",
      { ...ready, port: "5678" },
      () => Promise.resolve(),
      /unexpected debug_ready/,
    ],
  ] as const) {
    test(`cancels the waiting worker and reports it when ${name}`, async () => {
      const client = new DebugClient();
      const run = debugRun(client, attach);
      client.emit("debug_ready", { ...params, run_id: client.runId });
      await assert.rejects(run, error);
      assert.deepStrictEqual(client.sent[1], {
        method: "cancel",
        params: { run_id: client.runId },
      });
    });
  }
});
