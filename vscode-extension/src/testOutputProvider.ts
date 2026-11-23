import * as vscode from "vscode";
import type { RoomClient } from "./roomClient";
import { parseTestOutputQuery, TEST_OUTPUT_SCHEME, testOutputQuery } from "./testResults";

/** The read-only document with a test's actual output, for `vscode.diff`. */
export function testOutputUri(runId: string, index: number, testName: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: TEST_OUTPUT_SCHEME,
    // The path is what the editor tab shows.
    path: `/Test ${testName} output`,
    query: testOutputQuery(runId, index),
  });
}

/**
 * Serves the actual output of the room's latest test run. Each run has its
 * own documents, so an open comparison keeps showing the run it came from.
 */
export class TestOutputProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly client: RoomClient) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const target = parseTestOutputQuery(uri.query);
    const run = this.client.testRun;
    const testCase = target && run?.id === target.runId ? run.cases[target.index] : undefined;

    return testCase
      ? testCase.stdout
      : "This output is no longer available: a newer test run has replaced it.\n";
  }
}
