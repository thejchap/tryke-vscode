import * as vscode from "vscode";
import { TrykeConfig } from "./config";
import { log } from "./log";
import { DebugReadyParams } from "./schema";
import { ensureServerForRun, dispatchRun } from "./serverRunner";

/** The configuration that attaches VS Code to the worker's debugpy. */
export function buildAttachConfig(ready: DebugReadyParams): vscode.DebugConfiguration {
  return {
    name: "Tryke: Debug Tests",
    type: ready.adapter,
    request: "attach",
    connect: { host: ready.host, port: ready.port },
  };
}

function hasDebugger(type: string): boolean {
  return vscode.extensions.all.some((extension) => {
    const manifest = extension.packageJSON as {
      contributes?: { debuggers?: { type?: string }[] };
    };
    return manifest.contributes?.debuggers?.some((d) => d.type === type) ?? false;
  });
}

async function attach(
  ready: DebugReadyParams,
  testRun: vscode.TestRun,
  onDetach: () => void,
  subs: vscode.Disposable[],
): Promise<void> {
  const config = buildAttachConfig(ready);
  log("debug: attaching to worker pid", ready.pid, "at", `${ready.host}:${ready.port}`);

  // The Stop button only detaches from an attached process, which would leave
  // the tests running. Watching the requests, not the end of the session, tells
  // that apart from a worker that crashed and still has a result to report.
  // Registered before the wait below, because the run can end during it.
  subs.push(vscode.debug.registerDebugAdapterTrackerFactory(config.type, {
    createDebugAdapterTracker(session) {
      const connect = session.configuration["connect"] as { port?: number } | undefined;
      // Sessions for the test's own subprocesses have a parent.
      if (connect?.port !== ready.port || session.parentSession !== undefined) {
        return undefined;
      }
      let terminated = false;
      return {
        onDidSendMessage: (message: { event?: string }) => {
          terminated ||= message.event === "terminated";
        },
        onWillReceiveMessage: (message: {
          command?: string;
          arguments?: { restart?: boolean };
        }) => {
          if (
            message.command === "disconnect" &&
            message.arguments?.restart !== true &&
            !terminated
          ) {
            log("debug: debugger stopped, cancelling the run");
            onDetach();
          }
        },
      };
    },
  }));
  const started = await vscode.debug.startDebugging(
    vscode.workspace.workspaceFolders?.[0],
    config,
    // Linking the run closes the session when the run ends. The run has
    // already started, so saving files now would only make them differ from
    // the code that is running.
    { testRun, suppressSaveBeforeStart: true },
  );
  if (!started) {
    throw new Error("VS Code could not attach the Python debugger");
  }
  log("debug: session started for worker pid", ready.pid);
}

/**
 * Run tests on the server and attach the Python debugger to the worker. Only
 * the server can say where to attach, so this ignores `tryke.mode`.
 */
export async function runDebug(
  request: vscode.TestRunRequest,
  testRun: vscode.TestRun,
  testMap: Map<string, vscode.TestItem>,
  config: TrykeConfig,
  workspaceRoot: string,
  token: vscode.CancellationToken,
): Promise<void> {
  if (!hasDebugger("debugpy")) {
    throw new Error("install the Python Debugger extension (ms-python.debugpy) to debug tests");
  }
  const client = await ensureServerForRun(config, workspaceRoot);
  // Older servers ignore `debug` and would run the tests without stopping.
  if (!client.supportsDebug) {
    throw new Error("this version of Tryke cannot debug tests; update Tryke");
  }

  const cancellation = new vscode.CancellationTokenSource();
  const cancel = (): void => cancellation.cancel();
  const subs: vscode.Disposable[] = [cancellation, token.onCancellationRequested(cancel)];
  if (token.isCancellationRequested) {
    cancel();
  }
  try {
    await dispatchRun(
      client,
      request,
      testRun,
      testMap,
      config,
      workspaceRoot,
      cancellation.token,
      {
        stopServerOnCancel: true,
        onDebugReady: (ready) => attach(ready, testRun, cancel, subs),
      },
    );
  } finally {
    subs.forEach((sub) => void sub.dispose());
  }
}
