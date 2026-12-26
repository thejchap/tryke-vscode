const vscode = require("vscode");

exports.activate = () => ({
  results: () => vscode.tests.testResults,
  observe: () => vscode.tests.createTestObserver(),
});
