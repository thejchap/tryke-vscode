import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig } from "@vscode/test-cli";

// The e2e suite opens a copy of e2e/workspace, configured to use the tryke in
// TRYKE_COMMAND and TRYKE_PYTHON (default: `tryke` and `python3` on PATH).
function e2eWorkspace() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "tryke-e2e-")));
	cpSync("e2e/workspace", root, { recursive: true });
	mkdirSync(join(root, ".vscode"));
	writeFileSync(
		join(root, ".vscode/settings.json"),
		JSON.stringify({
			"tryke.command": process.env.TRYKE_COMMAND ?? "tryke",
			"tryke.python": process.env.TRYKE_PYTHON ?? "python3",
		}),
	);
	return root;
}

export default defineConfig([
	{ label: "unit", files: "out/test/**/*.test.js" },
	{
		label: "e2e",
		files: "out/e2e/**/*.test.js",
		workspaceFolder: e2eWorkspace(),
		installExtensions: ["ms-python.debugpy"],
		extensionDevelopmentPath: [resolve("."), resolve("e2e/harness")],
		launchArgs: [
			"--disable-workspace-trust",
			"--enable-proposed-api=thejchap.tryke-e2e-harness",
		],
		mocha: { timeout: 60_000 },
	},
]);
