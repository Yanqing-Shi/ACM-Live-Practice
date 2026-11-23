import * as vscode from "vscode";
import type { RoomClient } from "./roomClient";
import { parseTestOutputQuery, TEST_OUTPUT_SCHEME, testOutputQuery, testResultText } from "./testResults";

/** The read-only document with a test's actual output, for `vscode.diff`. */
export function testOutputUri(runId: string, index: number, testName: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: TEST_OUTPUT_SCHEME,
    // The path is what the editor tab shows.
    path: `/Test ${testName} output`,
    query: testOutputQuery(runId, index),
  });
}

/** The read-only document with an interactive test's result and conversation. */
export function testConversationUri(runId: string, index: number, testName: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: TEST_OUTPUT_SCHEME,
    path: `/Test ${testName} conversation`,
    query: testOutputQuery(runId, index, "conversation"),
  });
}

/**
 * Serves the actual output of the room's latest test run, or an interactive
 * test's conversation. Each run has its
 * own documents, so an open comparison keeps showing the run it came from.
 */
export class TestOutputProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly client: RoomClient) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const target = parseTestOutputQuery(uri.query);
    const run = this.client.testRun;
    const testCase = target && run?.id === target.runId ? run.cases[target.index] : undefined;

    if (!target || !testCase) return "This output is no longer available: a newer test run has replaced it.\n";

    return target.kind === "conversation" ? testResultText(testCase) : testCase.stdout;
  }
}
