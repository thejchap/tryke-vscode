// Drives the Debug profile with the real Python debugger attached to a real
// tryke worker.
import * as assert from "assert";
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { InitializeResponseSchema } from "../schema";
// @grep
import { alive, FAILED, Harness, leafStates, PASSED, root, setMode, waitFor } from "./helpers";

const uri = (name: string): vscode.Uri => vscode.Uri.file(path.join(root, name));

async function lineOf(file: vscode.Uri, text: string): Promise<number> {
  const document = await vscode.workspace.openTextDocument(file);
  const line = document.getText().split("\n").findIndex((l) => l.includes(text));
  assert.notStrictEqual(line, -1, `${text} is not in ${file.fsPath}`);
  return line;
}

function serverCanDebug(): boolean {
  const config = vscode.workspace.getConfiguration("tryke");
  const command = config.get<string>("command");
  const python = config.get<string>("python");
  assert.ok(command !== undefined && python !== undefined);
  const { stdout, stderr, status, error } = cp.spawnSync(command, ["server", "--root", root, "--python", python], {
    input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
    encoding: "utf8",
  });
  assert.ifError(error);
  assert.strictEqual(status, 0, `tryke server failed: ${stderr}`);
  for (const line of stdout.split("\n").filter((l) => l !== "")) {
    const message = JSON.parse(line) as { id?: number; result?: unknown };
    if (message.id === 1) {
      return InitializeResponseSchema.safeParse(message.result).data?.capabilities.debug ?? false;
    }
  }
  return false;
}

suite("Debugging from the Test Explorer", () => {
  let harness: Harness;
  let stops = 0;
  const subs: vscode.Disposable[] = [];

  suiteSetup(async function () {
    if (!serverCanDebug()) {
      this.skip();
    }
    const extension = vscode.extensions.getExtension<Harness>("thejchap.tryke-e2e-harness");
    assert.ok(extension);
    harness = await extension.activate();
    const observer = harness.observe();
    subs.push(observer);
    await vscode.commands.executeCommand("workbench.view.testing.focus");
    await waitFor("test discovery", () => (observer.tests.length > 0 ? true : undefined));
    // The default mode: debugging has to work without opting in to the server.
    await setMode("direct");

    for (const [name, text] of [
      ["test_sample.py", "expect(1).to_equal(1)"],
      ["test_slow.py", "deadline ="],
    ] as const) {
      const position = new vscode.Position(await lineOf(uri(name), text), 0);
      vscode.debug.addBreakpoints([
        new vscode.SourceBreakpoint(new vscode.Location(uri(name), position)),
      ]);
    }
    subs.push(
      vscode.debug.registerDebugAdapterTrackerFactory("debugpy", {
        createDebugAdapterTracker: () => ({
          onDidSendMessage: (message: { event?: string; body?: { reason?: string } }) => {
            if (message.event === "stopped" && message.body?.reason === "breakpoint") {
              stops++;
            }
          },
        }),
      }),
    );
  });

  teardown(() => {
    for (const name of ["hold", "pids"]) {
      fs.rmSync(path.join(root, name), { force: true });
    }
  });

  suiteTeardown(() => {
    vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
    subs.forEach((sub) => void sub.dispose());
  });

  // Choose Debug on a test and wait until it is paused at its breakpoint.
  async function debugUntilStopped(name: string, test: string): Promise<{
    session: vscode.DebugSession;
    worker: number;
    finished: Promise<Record<string, number | undefined>>;
  }> {
    const runs = harness.results().length;
    const seen = stops;
    const editor = await vscode.window.showTextDocument(uri(name));
    const line = await lineOf(uri(name), `def ${test}():`);
    editor.selection = new vscode.Selection(line, 4, line, 4);
    void vscode.commands.executeCommand("testing.debugAtCursor");

    const { session, frameId } = await waitFor("the breakpoint", () => {
      const item = vscode.debug.activeStackItem;
      return stops > seen && item instanceof vscode.DebugStackFrame ? item : undefined;
    });
    const pid = (await session.customRequest("evaluate", {
      expression: "__import__('os').getpid()",
      frameId,
    })) as { result: string };
    return {
      session,
      worker: Number(pid.result),
      finished: waitFor("the run to finish", () => {
        const results = harness.results();
        return results.length > runs ? results[0] : undefined;
      }).then((run) => leafStates(run.results)),
    };
  }

  const sessionClosed = () =>
    waitFor("the debug session to close", () =>
      vscode.debug.activeDebugSession === undefined ? true : undefined,
    );

  test("stops at a breakpoint, then reports the result and closes the session", async () => {
    const { finished } = await debugUntilStopped("test_sample.py", "passes");
    await vscode.commands.executeCommand("workbench.action.debug.continue");
    assert.strictEqual((await finished)["test_sample.py::passes"], PASSED);
    await sessionClosed();
  });

  for (const [name, stop] of [
    ["the debug session", (s: vscode.DebugSession) => vscode.debug.stopDebugging(s)],
    ["the test run", () => vscode.commands.executeCommand("testing.cancelRun")],
  ] as const) {
    test(`stopping ${name} at a breakpoint ends both`, async () => {
      // Detaching lets the test continue until the cancel arrives, so use one
      // that would keep going.
      fs.writeFileSync(path.join(root, "hold"), "");
      const { session, worker, finished } = await debugUntilStopped("test_slow.py", "slow");
      await stop(session);
      const state = (await finished)["test_slow.py::slow"];
      assert.ok(state !== PASSED && state !== FAILED, `unexpected state ${state}`);
      await sessionClosed();
      await waitFor("the worker to exit", () => (alive(worker) ? undefined : true));
    });
  }

  test("a normal run still works after debugging", async () => {
    await setMode("server");
    const runs = harness.results().length;
    void vscode.commands.executeCommand("testing.runAll");
    const run = await waitFor("the run to finish", () => {
      const results = harness.results();
      return results.length > runs ? results[0] : undefined;
    });
    assert.strictEqual(leafStates(run.results)["test_sample.py::passes"], PASSED);
  });
});
