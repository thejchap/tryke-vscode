import * as assert from "assert";
import * as vscode from "vscode";

// The parts of the proposed `testObserver` API the harness extension exposes.
interface ResultSnapshot {
  id: string;
  taskStates: readonly { state: number }[];
  children: readonly ResultSnapshot[];
}
export interface Harness {
  results(): readonly { completedAt: number; results: readonly ResultSnapshot[] }[];
  observe(): vscode.Disposable & { tests: readonly vscode.TestItem[] };
}

export const PASSED = 3;
export const FAILED = 4;

const folder = vscode.workspace.workspaceFolders?.[0];
assert.ok(folder, "the e2e workspace must be open");
export const root = folder.uri.fsPath;

export async function waitFor<T>(what: string, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = probe();
    if (value !== undefined) {
      return value;
    }
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function leafStates(items: readonly ResultSnapshot[]): Record<string, number | undefined> {
  const states: Record<string, number | undefined> = {};
  for (const item of items) {
    if (item.children.length > 0) {
      Object.assign(states, leafStates(item.children));
    } else {
      states[item.id] = item.taskStates[0]?.state;
    }
  }
  return states;
}

export async function setMode(mode: "direct" | "server"): Promise<void> {
  await vscode.workspace
    .getConfiguration("tryke")
    .update("mode", mode, vscode.ConfigurationTarget.Workspace);
}
