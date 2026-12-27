// Drives the bundled extension through the Test Explorer's own commands
// against a real tryke, in a workspace that has only a tryke.toml.
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { alive, FAILED, Harness, leafStates, PASSED, root, setMode, waitFor } from "./helpers";

const file = (name: string): string => path.join(root, name);

suite("Test Explorer in a tryke.toml-only workspace", () => {
  let harness: Harness;
  let observer: ReturnType<Harness["observe"]>;

  // Start a run of everything; the returned promise has its final states.
  function runAll(): Promise<Record<string, number | undefined>> {
    const before = harness.results().length;
    void vscode.commands.executeCommand("testing.runAll");
    return waitFor("the run to finish", () => {
      const results = harness.results();
      return results.length > before ? results[0] : undefined;
    }).then((run) => leafStates(run.results));
  }

  async function slowTestPids(): Promise<{ worker: number; server: number }> {
    const text = await waitFor("the slow test to start", () =>
      fs.existsSync(file("pids")) ? fs.readFileSync(file("pids"), "utf8") : undefined,
    );
    fs.rmSync(file("pids"));
    const [worker, server] = text.split(" ").map(Number);
    assert.ok(worker !== undefined && server !== undefined);
    return { worker, server };
  }

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension<Harness>("thejchap.tryke-e2e-harness");
    assert.ok(extension);
    harness = await extension.activate();
    observer = harness.observe();
    await waitFor("the extension to activate on tryke.toml", () =>
      vscode.extensions.getExtension("thejchap.tryke-vscode")?.isActive === true ? true : undefined,
    );
    await vscode.commands.executeCommand("workbench.view.testing.focus");
    await waitFor("test discovery", () => (observer.tests.length > 0 ? true : undefined));
  });

  suiteTeardown(() => {
    observer.dispose();
  });

  for (const mode of ["direct", "server"] as const) {
    test(`reports passing and failing tests in ${mode} mode`, async () => {
      await setMode(mode);
      assert.deepStrictEqual(await runAll(), {
        "test_sample.py::passes": PASSED,
        "test_sample.py::fails": FAILED,
        "test_slow.py::slow": PASSED,
      });
      fs.rmSync(file("pids"));
    });
  }

  test("stops a server-mode run without losing the server", async () => {
    await setMode("server");
    fs.writeFileSync(file("hold"), "");
    const run = runAll();
    const { worker, server } = await slowTestPids();
    await vscode.commands.executeCommand("testing.cancelRun");
    assert.notStrictEqual((await run)["test_slow.py::slow"], PASSED);
    await waitFor("the cancelled test's worker to exit", () => (alive(worker) ? undefined : true));

    fs.rmSync(file("hold"));
    assert.strictEqual((await runAll())["test_slow.py::slow"], PASSED);
    assert.strictEqual((await slowTestPids()).server, server, "the server was restarted");
  });

  test("a run started right after stopping one on a frozen server passes", async () => {
    await setMode("server");
    fs.writeFileSync(file("hold"), "");
    const run = runAll();
    const { server } = await slowTestPids();
    process.kill(server, "SIGSTOP");
    try {
      await vscode.commands.executeCommand("testing.cancelRun");
      assert.notStrictEqual((await run)["test_slow.py::slow"], PASSED);

      fs.rmSync(file("hold"));
      assert.strictEqual((await runAll())["test_slow.py::slow"], PASSED);
      assert.notStrictEqual((await slowTestPids()).server, server);
      assert.ok(!alive(server), "the frozen server is still running");
    } finally {
      if (alive(server)) {
        process.kill(server, "SIGCONT");
      }
    }
  });
});
