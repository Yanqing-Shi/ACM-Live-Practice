// Runs inside a real VS Code whose folder is an ICPC Live room, joined as
// "Alice". A second member, "Bob", is a plain WebSocket client driven from
// here. Everything Alice does goes through the same VS Code APIs the
// Explorer and editors use.
import * as assert from "assert";
import * as vscode from "vscode";
import WebSocket from "ws";
import type { FolderChoice } from "../companion";
import type { ExtensionApi } from "../extension";
import type {
  Capability,
  ClientMessage,
  ErrorMessage,
  RoomStateMessage,
  RunRecord,
  RunResultMessage,
  ServerMessage,
} from "../protocol";
import { inputUri, roomUri } from "../roomFileSystemProvider";
import { seatFolderName } from "../roomUris";
import { castleDefense } from "../test/companionSample";
import { freePort } from "./freePort";

const identity = JSON.parse(process.env.ICPC_LIVE_TEST_IDENTITY as string) as {
  serverUrl: string;
  roomId: string;
  userName: string;
};

async function until<T>(
  label: string,
  check: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 8000
): Promise<T> {
  const started = Date.now();

  for (;;) {
    const value = await check();

    if (value) return value;

    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for: ${label}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function rejects(label: string, action: () => Thenable<unknown>, pattern: RegExp): Promise<void> {
  try {
    await action();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const text = error instanceof Error ? `${error.name} ${String(code)} ${error.message}` : String(error);

    assert.ok(pattern.test(text), `${label}: unexpected error "${text}"`);
    return;
  }

  assert.fail(`${label}: expected it to be refused`);
}

/**
 * Bob: a teammate using nothing but the wire protocol. Unless `caps` are
 * given, it announces no optional features, like a client from before them.
 */
class Teammate {
  state: RoomStateMessage | null = null;
  readonly messages: ServerMessage[] = [];
  private socket: WebSocket | undefined;

  async join(name: string, caps: Capability[] = []): Promise<void> {
    const socket = new WebSocket(identity.serverUrl.replace(/^http/, "ws"));

    this.socket = socket;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as ServerMessage;

      this.messages.push(message);

      if (message.type === "room_state") this.state = message;

      if (message.type === "file_updated" && this.state) {
        this.state = {
          ...this.state,
          files: this.state.files.map((file) =>
            file.path === message.path ? { ...file, content: message.content } : file
          ),
        };
      }

      if (message.type === "console_input_updated" && this.state) {
        this.state = { ...this.state, consoleInput: message.consoleInput };
      }
    });

    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    this.send({
      type: "join_room",
      roomId: identity.roomId,
      userName: name,
      ...(caps.length > 0 ? { caps } : {}),
    });
    await until("teammate to join", () => this.state?.members.includes(name));
  }

  send(message: ClientMessage): void {
    if (!this.socket) throw new Error("The teammate has not joined yet");

    this.socket.send(JSON.stringify(message));
  }

  content(path: string): string | undefined {
    return this.state?.files.find((file) => file.path === path)?.content;
  }

  close(): void {
    this.socket?.terminate();
  }
}

/** Try to join as someone new, announcing nothing, and return the refusal. */
async function refusedJoin(name: string): Promise<ErrorMessage> {
  const socket = new WebSocket(identity.serverUrl.replace(/^http/, "ws"));
  let refusal: ErrorMessage | undefined;

  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString()) as ServerMessage;

    if (message.type === "error") refusal = message;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    socket.send(
      JSON.stringify({ type: "join_room", roomId: identity.roomId, userName: name } satisfies ClientMessage)
    );
    return await until("the join to be refused", () => refusal);
  } finally {
    socket.terminate();
  }
}

export async function run(): Promise<void> {
  const steps: string[] = [];
  const step = (name: string) => {
    steps.push(name);
    console.log(`  ✓ ${name}`);
  };

  const extension = vscode.extensions.getExtension<ExtensionApi>("icpc-live.icpc-live-vscode");

  assert.ok(extension, "extension is installed");

  const api = await extension.activate();
  const { client } = api;
  const bob = new Teammate();
  const carol = new Teammate();

  try {
    // --- The window is the room ---------------------------------------------------
    await until("the extension to join the room", () => client.state !== null, 15_000);

    const folder = vscode.workspace.workspaceFolders?.[0];

    assert.ok(folder, "a workspace folder is open");
    assert.equal(folder.uri.scheme, "icpc-room");
    // The Explorer and the window title say who this window is.
    assert.equal(folder.name, seatFolderName(identity));
    assert.match(folder.name, /\(Alice\)$/);
    assert.equal(client.isController, true);
    assert.deepEqual(await vscode.workspace.fs.readDirectory(folder.uri), []);
    step("opening the room folder joins the room; the workspace starts empty");

    const fs = vscode.workspace.fs;
    const at = (path: string) => roomUri(identity, path);
    const text = (value: string) => Buffer.from(value, "utf8");

    // --- New Folder / New File, as the Explorer does them ----------------------------
    await fs.createDirectory(at("A"));
    await fs.writeFile(at("A/main.cpp"), text(""));

    const newFile = new vscode.WorkspaceEdit();

    newFile.createFile(at("A/tests/1.in"), { contents: text("1 2\n") });
    assert.equal(await vscode.workspace.applyEdit(newFile), true);

    assert.deepEqual(await fs.readDirectory(folder.uri), [["A", vscode.FileType.Directory]]);
    assert.deepEqual(await fs.readDirectory(at("A")), [
      ["tests", vscode.FileType.Directory],
      ["main.cpp", vscode.FileType.File],
    ]);
    assert.equal(Buffer.from(await fs.readFile(at("A/tests/1.in"))).toString(), "1 2\n");
    assert.equal((await fs.stat(at("A/main.cpp"))).permissions, undefined, "writable for the controller");
    // This is the switch the Explorer's New File and New Folder buttons obey.
    assert.equal(fs.isWritableFileSystem("icpc-room"), true, "the room is writable with control");
    // VS Code treats "create folder" as "make sure it exists".
    await fs.createDirectory(at("A"));
    await rejects("writing a file over a folder", () => fs.writeFile(at("A"), text("x")), /directory|EISDIR|exists/i);
    await rejects("reading a missing file", () => fs.readFile(at("nope.txt")), /FileNotFound|not found/i);
    step("New Folder and New File create nested entries in the room");

    await bob.join("Bob");
    assert.deepEqual(bob.state?.files.map((file) => file.path).sort(), ["A/main.cpp", "A/tests/1.in"]);
    step("a teammate sees the same files");

    // --- Rename and delete ------------------------------------------------------------
    await fs.rename(at("A/main.cpp"), at("A/sol.cpp"));
    await fs.rename(at("A/tests"), at("A/cases"));
    await until("the renames to reach the teammate", () =>
      bob.content("A/sol.cpp") !== undefined && bob.content("A/cases/1.in") === "1 2\n"
    );
    await fs.delete(at("A/cases"), { recursive: true });
    await until("the delete to reach the teammate", () => bob.state?.files.length === 1);
    assert.deepEqual(await fs.readDirectory(at("A")), [["sol.cpp", vscode.FileType.File]]);
    step("rename and delete work on files and folders");

    // --- Typing is shared live, saving never conflicts ---------------------------------
    const document = await vscode.workspace.openTextDocument(at("A/sol.cpp"));
    const editor = await vscode.window.showTextDocument(document);

    assert.equal(await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "int main() {}\n")), true);
    await until("typed text to reach the teammate without saving", () =>
      bob.content("A/sol.cpp") === "int main() {}\n"
    );
    assert.equal(document.isDirty, true, "typing does not auto-save");
    assert.equal(await document.save(), true, "saving after live typing must not conflict");
    assert.equal(document.isDirty, false);

    // Real keystrokes this time, as a person would type them.
    editor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(1, 0));
    await vscode.commands.executeCommand("type", { text: "// second\n" });
    await until("the typed keystrokes to reach the teammate", () =>
      bob.content("A/sol.cpp") === "int main() {}\n// second\n"
    );
    assert.equal(await document.save(), true, "saving a second time must not conflict either");
    step("typing reaches the teammate live; saving works every time");

    // --- Handing control over ------------------------------------------------------------
    assert.equal(await editor.edit((edit) => edit.insert(new vscode.Position(2, 0), "// unsaved\n")), true);
    assert.equal(document.isDirty, true);

    bob.send({ type: "request_control" });
    await until("the control request to arrive", () => client.state?.controlRequests.includes("Bob"));
    await vscode.commands.executeCommand("icpcLive.approveControl");
    await until("control to move to the teammate", () => client.state?.currentController === "Bob");

    assert.equal(bob.content("A/sol.cpp"), "int main() {}\n// second\n// unsaved\n", "nothing typed is lost");
    await until("the document to be clean after the hand-over", () => !document.isDirty);
    step("giving control away first delivers and saves what was typed");

    // --- Without control everything is read-only ------------------------------------------
    await until("files to report read-only", async () =>
      (await fs.stat(at("A/sol.cpp"))).permissions === vscode.FilePermission.Readonly
    );
    // The whole room is declared read-only, so VS Code greys out New File,
    // New Folder, Rename and Delete instead of letting a name be typed first.
    await until("the room to be declared read-only", () => fs.isWritableFileSystem("icpc-room") === false);
    await rejects("writing without control", () => fs.writeFile(at("A/sol.cpp"), text("hacked")), /NoPermissions|control/i);
    await rejects("creating without control", () => fs.writeFile(at("new.txt"), text("")), /NoPermissions|control/i);
    await rejects("deleting without control", () => fs.delete(at("A/sol.cpp")), /NoPermissions|control/i);
    await rejects("renaming without control", () => fs.rename(at("A/sol.cpp"), at("A/x.cpp")), /NoPermissions|control/i);

    const before = document.getText();

    const locked = await vscode.window.showTextDocument(document);
    let sawForeignText = false;
    const watcher = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === document && document.getText().includes("HACKED")) sawForeignText = true;
    });

    await vscode.commands.executeCommand("type", { text: "HACKED" });
    await locked.edit((edit) => edit.insert(new vscode.Position(0, 0), "HACKED"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    watcher.dispose();
    assert.equal(sawForeignText, false, "the editor is locked, not edited and then reverted");
    assert.equal(document.getText(), before, "typing does nothing in a read-only room file");
    assert.equal(bob.content("A/sol.cpp"), before);
    step("without control, files cannot be edited, created, renamed or deleted");

    // --- Watching the controller ------------------------------------------------------------
    bob.send({ type: "update_file", path: "A/sol.cpp", content: "// bob's version\n" });
    await until("the open document to show the controller's text", () =>
      document.getText() === "// bob's version\n"
    );
    assert.equal(document.isDirty, false);

    bob.send({ type: "create_file", path: "B/b.py", content: "print('b')\n" });
    await until("the new file to appear", async () => {
      try {
        return (await fs.stat(at("B/b.py"))).type === vscode.FileType.File;
      } catch {
        return false;
      }
    });
    await until("the editor to follow the controller to the new file", () =>
      vscode.window.visibleTextEditors.some(
        (visible) => visible.document.uri.toString() === at("B/b.py").toString()
      )
    );
    step("an observer's editor shows the controller's edits and follows their file");

    // --- Getting control back ----------------------------------------------------------------
    // The command behind the Request Control buttons next to the file tree
    // and at the top of a read-only editor.
    await vscode.commands.executeCommand("icpcLive.requestControlButton");
    await until("the teammate to see the request", () => bob.state?.controlRequests.includes("Alice"));
    bob.send({ type: "approve_control", targetUserName: "Alice" });
    await until("control to come back", () => client.canEdit);
    await until("files to be writable again", async () =>
      (await fs.stat(at("A/sol.cpp"))).permissions === undefined
    );
    await until("the room to be declared writable again", () => fs.isWritableFileSystem("icpc-room") === true);

    const again = await vscode.window.showTextDocument(document);

    again.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 0));
    await vscode.commands.executeCommand("type", { text: "int mine; " });
    await until("the editor to accept typing again", () =>
      document.getText() === "int mine; // bob's version\n"
    ).catch((error: Error) => {
      throw new Error(`${error.message}; the document is ${JSON.stringify(document.getText())}`);
    });
    await until("the typing to reach the teammate", () =>
      bob.content("A/sol.cpp") === "int mine; // bob's version\n"
    );
    assert.equal(await document.save(), true);
    assert.ok(again);
    step("after getting control back, typing works again");

    // --- Program input and Run -----------------------------------------------------------------
    await fs.writeFile(at("run.py"), text("a, b = map(int, input().split())\nprint('answer', a * b)\n"));

    const input = await vscode.workspace.openTextDocument(inputUri(identity.roomId));
    const inputEditor = await vscode.window.showTextDocument(input);

    assert.equal(await inputEditor.edit((edit) => edit.insert(new vscode.Position(0, 0), "6 7\n")), true);
    await until("the program input to reach the teammate", () => bob.state?.consoleInput === "6 7\n");

    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at("run.py")));
    await until("the room to switch to the open file", () => client.state?.activeFilePath === "run.py");
    await vscode.commands.executeCommand("icpcLive.runCode");

    const result = await until(
      "the run result",
      () =>
        bob.messages.find(
          (message): message is RunResultMessage =>
            message.type === "run_result" && message.status !== "running" && message.status !== "queued"
        ),
      30_000
    );

    assert.equal(result.status, "ok", result.output);
    assert.match(result.stdout, /answer 42/);
    step("Run executes the open file with the typed input; everyone gets the result");

    // --- Samples from Competitive Companion ----------------------------------------------
    // The request is the one the browser extension sends; the questions an
    // import asks are answered through the test hooks.
    const settings = vscode.workspace.getConfiguration("icpcLive");
    const companionPort = await until("the Competitive Companion listener", () => api.companion.port());
    const post = (port: number, data: unknown) =>
      fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
    let offered: FolderChoice[] = [];
    let existing: string[] = [];

    assert.equal(companionPort, settings.get<number>("companion.port"));
    api.companion.prompts.chooseFolder = async (_problem, choices) => {
      offered = choices;
      return "C";
    };
    api.companion.prompts.chooseExisting = async (_problem, _folder, replacing) => {
      existing = replacing.filter((file) => file.exists).map((file) => file.path);
      return "replace";
    };

    const cards = {
      ...castleDefense,
      name: "C. Cards",
      tests: [
        { input: "3\r\n1 2 3\r\n", output: "6" },
        { input: "1\n5\n\n", output: "5\n" },
      ],
    };

    assert.equal((await post(companionPort, cards)).status, 200);
    await until("the samples to reach the teammate", () => bob.content("C/2.ans") === "5\n");
    assert.equal(bob.content("C/1.in"), "3\n1 2 3\n");
    assert.equal(bob.content("C/1.ans"), "6\n");
    assert.equal(bob.content("C/2.in"), "1\n5\n");
    assert.deepEqual(await fs.readDirectory(at("C")), [
      ["1.ans", vscode.FileType.File],
      ["1.in", vscode.FileType.File],
      ["2.ans", vscode.FileType.File],
      ["2.in", vscode.FileType.File],
    ]);
    // The open file, run.py, is at the top: that folder came first, then a
    // new one named after the problem.
    assert.deepEqual(
      offered.slice(0, 2).map((choice) => [choice.path, choice.reason, choice.exists]),
      [
        ["", "open file", true],
        ["C", "problem", false],
      ]
    );
    // New files do not take over the room's active file.
    await until("the file being worked on to stay the room's active file", () =>
      client.state?.activeFilePath === "run.py" && bob.state?.activeFilePath === "run.py"
    );

    // Sent again with other samples, the tests of the same names are
    // replaced, also in an editor that has one open.
    const sample = await vscode.workspace.openTextDocument(at("C/1.in"));

    assert.equal(sample.getText(), "3\n1 2 3\n");
    assert.equal((await post(companionPort, { ...cards, tests: [{ input: "2\n7 8\n", output: "15\n" }] })).status, 200);
    await until("the teammate to get the new sample", () =>
      bob.content("C/1.in") === "2\n7 8\n" && bob.content("C/1.ans") === "15\n"
    );
    await until("the open document to show the new sample", () => sample.getText() === "2\n7 8\n");
    assert.deepEqual(existing, ["C/1.in", "C/1.ans"]);
    assert.equal(sample.isDirty, false);
    assert.equal(bob.content("C/2.in"), "1\n5\n", "other tests are left alone");

    // The settings stop the listener and move it to another port.
    const otherPort = await freePort();

    await settings.update("companion.enabled", false, vscode.ConfigurationTarget.Global);
    await until("the listener to stop", () => api.companion.port() === null);
    await rejects("sending while it is off", () => post(companionPort, cards), /fetch failed|ECONNREFUSED/);
    await settings.update("companion.port", otherPort, vscode.ConfigurationTarget.Global);
    await settings.update("companion.enabled", true, vscode.ConfigurationTarget.Global);
    await until("the listener on the new port", () => api.companion.port() === otherPort);
    step("samples sent by Competitive Companion become test files for everyone; settings move or stop the listener");

    // --- Run History ---------------------------------------------------------------------
    // This window announced "runs": room updates list the run without its
    // output, and opening it in Run History fetches the output.
    const listed = await until("the run to appear in the history", () => client.state?.runs?.[0]);

    assert.equal(client.state?.runHistory.length, 0);
    assert.equal("output" in listed, false, "the room update carries no output");

    const opened = await vscode.commands.executeCommand<RunRecord | undefined>(
      "icpcLive.openRunOutput",
      listed
    );

    assert.match(opened?.output ?? "", /answer 42/);
    assert.equal(opened?.stdinContent, "6 7\n");
    // The teammate announced nothing, as an older client, and gets full records.
    await until("the teammate's history", () => bob.state?.runHistory.length === 1);
    assert.match(bob.state?.runHistory[0].output ?? "", /answer 42/);
    step("Run History lists runs without output and fetches it when a run is opened");

    // --- Looking back: a run's file, restoring it, the review ------------------------------
    const ranSource = "a, b = map(int, input().split())\nprint('answer', a * b)\n";

    await fs.writeFile(at("run.py"), text("print('changed later')\n"));
    await until("the change to reach the teammate", () => bob.content("run.py") === "print('changed later')\n");

    const sourceDocument = await vscode.commands.executeCommand<vscode.TextDocument | undefined>(
      "icpcLive.showRunSource",
      listed
    );

    assert.equal(sourceDocument?.uri.scheme, "icpc-live-view", "a read-only document");
    assert.equal(sourceDocument?.getText(), ranSource);
    step("Show Source opens the file as the run used it, read-only");

    // The answer is given here; a person picks it in a dialog.
    const restoredPath = await vscode.commands.executeCommand<string | undefined>(
      "icpcLive.restoreRunFile",
      listed,
      "Restore as Copy"
    );

    assert.equal(restoredPath, "run.restored.py");
    await until("the copy to reach the teammate", () => bob.content("run.restored.py") === ranSource);
    assert.equal(bob.content("run.py"), "print('changed later')\n");
    step("Restore File can put the run's file back as a copy next to it");

    const reviewDocument = await vscode.commands.executeCommand<vscode.TextDocument | undefined>(
      "icpcLive.showReview"
    );
    const report = reviewDocument?.getText() ?? "";

    assert.match(report, /^ICPC Live review of room /);
    assert.match(report, /Keyboard time\n {2}(Alice|Bob) /);
    assert.match(report, /run\.py +Alice +finished/);
    step("Show Review opens a report of keyboard time and runs");

    // --- Sample tests --------------------------------------------------------------------------
    await fs.writeFile(at("T/sol.py"), text("print(sum(map(int, input().split())))\n"));
    await fs.writeFile(at("T/1.in"), text("1 2\n"));
    await fs.writeFile(at("T/1.ans"), text("3\n"));
    await fs.writeFile(at("T/2.in"), text("2 2\n"));
    // Wrong on purpose: the solution prints 4.
    await fs.writeFile(at("T/2.ans"), text("5\n"));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at("T/sol.py")));
    await until("the room to switch to the solution", () => client.state?.activeFilePath === "T/sol.py");
    assert.equal(client.can("tests"), true, "the server runs tests");
    await vscode.commands.executeCommand("icpcLive.runTests");

    const items = await until(
      "the Tests view to show the results",
      () => {
        const view = api.testViewItems();

        return view[0]?.label === "1 of 2 passed" ? view : undefined;
      },
      30_000
    );

    assert.deepEqual(
      items.map((item) => [item.label, item.description.split(" · ")[0]]),
      [
        ["1 of 2 passed", "T/sol.py"],
        ["Test 1", "accepted"],
        ["Test 2", "wrong answer"],
      ]
    );

    // Bob's client predates tests: it gets the summary, not each test.
    const summary = await until("the teammate to get the summary", () =>
      bob.messages.find(
        (message): message is RunResultMessage =>
          message.type === "run_result" && message.kind === "tests" && message.status === "ok"
      )
    );

    assert.match(summary.output, /1 of 2 passed/);
    assert.equal(bob.messages.some((message) => message.type === "test_case_result"), false);

    // Clicking the failing test compares the expected and the actual output.
    const failing = items[2];

    assert.ok(failing.kind === "test");
    await vscode.commands.executeCommand("icpcLive.showTestResult", failing.runId, failing.index);

    const diff = await until("the comparison to open", () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;

      return input instanceof vscode.TabInputTextDiff ? input : undefined;
    });

    assert.equal(diff.original.toString(), at("T/2.ans").toString());
    assert.equal(diff.modified.scheme, "icpc-test-output");
    assert.equal((await vscode.workspace.openTextDocument(diff.modified)).getText(), "4\n");
    step("Run Tests runs every sample test; the Tests view shows each verdict and opens a comparison");

    // --- Stop ----------------------------------------------------------------------------------
    await fs.writeFile(at("loop.py"), text("import time\nwhile True:\n    print('tick', flush=True)\n    time.sleep(0.2)\n"));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at("loop.py")));
    await until("the room to switch to the endless program", () => client.state?.activeFilePath === "loop.py");
    assert.equal(client.can("stop"), true, "the server can stop a run");

    const seenBefore = bob.messages.length;

    await vscode.commands.executeCommand("icpcLive.runCode");
    await until("the program to be running", () => client.state?.running === true);
    // What it flushes is in the output panel while it runs.
    await until("the program's output to appear while it runs", () => /^\[Running by Alice\.\.\.\]\ntick\n/.test(api.runOutputText()));
    assert.equal(client.state?.running, true);
    await vscode.commands.executeCommand("icpcLive.stopRun");

    const stopped = await until(
      "the stopped run's result",
      () =>
        bob.messages
          .slice(seenBefore)
          .find(
            (message): message is RunResultMessage =>
              message.type === "run_result" && message.status !== "running" && message.status !== "queued"
          ),
      15_000
    );

    assert.equal(stopped.stopped, true, stopped.output);
    assert.match(stopped.output, /^\[Stopped by Alice\]/);
    await until("the room to show that nothing runs", () => client.state?.running === false);
    // This window announced "runs", so its room updates list summaries.
    assert.equal(client.state?.runs?.at(-1)?.stopped, true);
    assert.match(api.runOutputText(), /^\[Stopped by Alice\]/, "the result replaced the live output");
    step("an endless program's output appears while it runs; Stop Run ends it; the teammate sees that it was stopped");

    // --- Stress test ---------------------------------------------------------------------------
    // The generator prints its seed modulo 7; the solution is wrong from 3 on.
    await fs.writeFile(at("S/gen.py"), text("import sys\nprint(int(sys.argv[1]) % 7)\n"));
    await fs.writeFile(at("S/brute.py"), text("print(int(input()) * 2)\n"));
    await fs.writeFile(at("S/sol.py"), text("n = int(input())\nprint(n * 2 if n < 3 else n * 2 + 1)\n"));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at("S/sol.py")));
    await until("the room to switch to the solution", () => client.state?.activeFilePath === "S/sol.py");
    assert.equal(client.can("stress"), true, "the server runs stress tests");

    const beforeStress = bob.messages.length;

    await vscode.commands.executeCommand("icpcLive.stressTest");

    const found = await until(
      "the stress test to end",
      () => {
        const run = client.stressRun;

        return run && run.solutionPath === "S/sol.py" && run.outcome !== "running" ? run : undefined;
      },
      30_000
    );

    assert.equal(found.outcome, "difference", found.detail);
    assert.deepEqual([found.generatorPath, found.brutePath], ["S/gen.py", "S/brute.py"]);
    assert.deepEqual(found.savedPaths, ["S/stress.in", "S/stress.ans", "S/stress.out"]);
    await until("the teammate to see the saved case", () => bob.content("S/stress.in") !== undefined);

    const seedInput = Number(bob.content("S/stress.in"));

    assert.ok(seedInput >= 3, `the saved input ${seedInput} is one the solution gets wrong`);
    assert.equal(bob.content("S/stress.ans"), `${seedInput * 2}\n`);

    // Bob's client predates stress tests: it gets the summary only.
    const stressSummary = await until("the teammate to get the summary", () =>
      bob.messages
        .slice(beforeStress)
        .find(
          (message): message is RunResultMessage =>
            message.type === "run_result" && message.kind === "stress" && message.status === "ok"
        )
    );

    assert.match(stressSummary.output, /^\[Stress test by Alice: the outputs differ on seed \d+\]/);
    assert.equal(bob.messages.some((message) => message.type === "stress_progress"), false);

    await vscode.commands.executeCommand("icpcLive.showStressCase");

    const stressDiff = await until("the stress case comparison to open", () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;

      return input instanceof vscode.TabInputTextDiff && input.original.toString() === at("S/stress.ans").toString()
        ? input
        : undefined;
    });

    assert.equal(stressDiff.modified.toString(), at("S/stress.out").toString());
    step("Stress Test finds the failing input, saves it next to the solution and opens a comparison");

    // --- Interactive ---------------------------------------------------------------------------
    // The interactor asks once and accepts only the number in the test's input file.
    await fs.writeFile(
      at("I/interactor.py"),
      text(
        "import sys\nsecret = open(sys.argv[1]).read().strip()\nprint('guess', flush=True)\n" +
          "reply = sys.stdin.readline().strip()\nsys.exit(0 if reply == secret else f'expected {secret}, got {reply}')\n"
      )
    );
    await fs.writeFile(at("I/sol.py"), text("input()\nprint(42, flush=True)\n"));
    await fs.writeFile(at("I/1.in"), text("42\n"));
    await fs.writeFile(at("I/2.in"), text("7\n"));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at("I/sol.py")));
    await until("the room to switch to the interactive solution", () => client.state?.activeFilePath === "I/sol.py");
    assert.equal(client.can("interactive"), true, "the server runs interactive problems");

    const beforeInteractive = bob.messages.length;

    await vscode.commands.executeCommand("icpcLive.runInteractive");

    const interactiveItems = await until(
      "the Tests view to show the interactive results",
      () => {
        const view = api.testViewItems();

        return view[0]?.label === "1 of 2 passed" && view[0].description.includes("interactor") ? view : undefined;
      },
      30_000
    );

    assert.deepEqual(
      interactiveItems.map((item) => [item.label, item.description.split(" · ")[0]]),
      [
        ["1 of 2 passed", "I/sol.py with I/interactor.py"],
        ["Test 1", "accepted"],
        ["Test 2", "wrong answer"],
      ]
    );

    // Bob's client predates tests: it gets the summary, with the conversation.
    const interactiveSummary = await until("the teammate to get the interactive summary", () =>
      bob.messages
        .slice(beforeInteractive)
        .find(
          (message): message is RunResultMessage =>
            message.type === "run_result" && message.kind === "tests" && message.status === "ok"
        )
    );

    assert.match(interactiveSummary.output, /^\[Interactive tests by Alice: 1 of 2 passed\]/);
    assert.match(interactiveSummary.output, /< guess\n> 42\n/);

    // Clicking the failing test opens its conversation instead of a comparison.
    const rejected = interactiveItems[2];

    assert.ok(rejected.kind === "test");
    await vscode.commands.executeCommand("icpcLive.showTestResult", rejected.runId, rejected.index);

    const conversation = await until("the conversation to open", () => {
      const document = vscode.window.activeTextEditor?.document;

      return document?.uri.scheme === "icpc-test-output" && document.uri.path.endsWith("conversation")
        ? document
        : undefined;
    });

    assert.match(conversation.getText(), /^Test 2: wrong answer/);
    assert.match(conversation.getText(), /\nexpected 7, got 42\n/);
    assert.match(conversation.getText(), /< guess\n> 42\n/);
    step("Run Interactive runs the solution against interactor.py on each test; the Tests view and the conversation show it");

    // --- Run settings ---------------------------------------------------------------------------
    assert.equal(client.can("run_config"), true, "the server has run settings");
    assert.equal(api.runSettingsStatus(), "$(settings-gear) C++17 · release · 3 s");

    await fs.writeFile(
      at("S/main.cpp"),
      text(
        [
          "#include <algorithm>",
          "#include <iostream>",
          "#include <vector>",
          "consteval int answer() { return 42; }",
          "int main() { std::vector<int> v{3, 1, 2}; std::ranges::sort(v); std::cout << answer() << v[0] << '\\n'; }",
          "",
        ].join("\n")
      )
    );
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at("S/main.cpp")));
    await until("the room to switch to the C++20 program", () => client.state?.activeFilePath === "S/main.cpp");

    // What the picker sends when C++20, then a 2 s limit, are chosen in it.
    await vscode.commands.executeCommand("icpcLive.runSettings", { cppStandard: "20", timeLimitMs: 2000 });
    await until(
      "the status bar to show C++20 and 2 s",
      () => api.runSettingsStatus() === "$(settings-gear) C++20 · release · 2 s"
    );
    // Bob's client predates run settings, but the room's settings reach him too.
    await until(
      "the teammate to see the new settings",
      () => bob.state?.runConfig?.cppStandard === "20" && bob.state.runConfig.timeLimitMs === 2000
    );

    const beforeSettings = bob.messages.length;

    await vscode.commands.executeCommand("icpcLive.runCode");

    const cpp20 = await until(
      "the C++20 run result",
      () =>
        bob.messages
          .slice(beforeSettings)
          .find(
            (message): message is RunResultMessage =>
              message.type === "run_result" && message.status !== "running" && message.status !== "queued"
          ),
      60_000
    );

    assert.equal(cpp20.status, "ok", cpp20.output);
    assert.equal(cpp20.stdout, "421\n");
    assert.equal(cpp20.profile, "C++20, release");
    assert.equal(cpp20.timeLimitMs, 2000);
    assert.match(cpp20.output, /\n\[C\+\+20, release, time limit 2 s\]\n/);
    step("Run Settings sets C++20 and a 2 s limit; the status bar and the run's output show them");

    // --- Giving control without being asked ----------------------------------------------
    assert.equal(client.can("handoff"), true, "the server can hand control over directly");

    const runDocument = await vscode.workspace.openTextDocument(at("run.py"));
    const runEditor = await vscode.window.showTextDocument(runDocument);

    assert.equal(await runEditor.edit((edit) => edit.insert(new vscode.Position(0, 0), "# yours now\n")), true);
    assert.equal(runDocument.isDirty, true);

    // What the button on a teammate in the Members view runs. Bob announces
    // no features, like an older client: he just receives the new state.
    await vscode.commands.executeCommand("icpcLive.giveControl", { kind: "member", name: "Bob" });
    await until("control to move to the teammate", () =>
      client.state?.currentController === "Bob" && bob.state?.currentController === "Bob"
    );

    const timeline = bob.state?.controlTimeline || [];

    assert.equal(timeline[timeline.length - 1]?.type, "handed_over");
    assert.equal(bob.content("run.py")?.startsWith("# yours now\n"), true, "nothing typed is lost");
    await until("the document to be clean after giving control", () => !runDocument.isDirty);
    step("giving control to a teammate unasked first delivers and saves what was typed");

    // --- Locking the room ---------------------------------------------------------------------
    assert.equal(client.can("lock"), true, "the server can lock rooms");
    // Alice no longer holds control: any member may lock the room.
    await vscode.commands.executeCommand("icpcLive.lockRoom");
    await until("the room to be locked for everyone", () =>
      client.state?.locked === true && bob.state?.locked === true
    );

    // Someone new with the code is turned away at once, with the reason. A
    // client that announces nothing, like an older extension, gets "room_full".
    const refusal = await refusedJoin("Mallory");

    assert.equal(refusal.code, "room_full");
    assert.equal(refusal.message, "This room is locked. Ask a teammate inside to unlock it.");

    await vscode.commands.executeCommand("icpcLive.unlockRoom");
    await until("the room to be unlocked for everyone", () =>
      client.state?.locked === false && bob.state?.locked === false
    );
    step("any member can lock the room against new names and unlock it again");

    // --- Losing control by standing idle ----------------------------------------------------
    // The test server hands control over after 3 idle seconds (run.ts).
    assert.equal(client.can("idle"), true, "the server hands control over from an idle controller");
    bob.send({ type: "give_control", targetUserName: "Alice" });
    await until("control to come back", () => client.canEdit);
    await until("files to be writable again", async () =>
      (await fs.stat(at("run.py"))).permissions === undefined
    );
    await until("the room to be declared writable again", () => fs.isWritableFileSystem("icpc-room") === true);

    const idleDocument = await vscode.workspace.openTextDocument(at("run.py"));
    const idleEditor = await vscode.window.showTextDocument(idleDocument);

    // Right after control comes back, VS Code re-reads the files whose
    // permissions changed, and a re-read can replace an edit made in that
    // instant. The edit is made again until it sticks.
    await until("the typing to reach the teammate", async () => {
      if (!idleDocument.getText().startsWith("# back soon\n")) {
        await idleEditor.edit((edit) => edit.insert(new vscode.Position(0, 0), "# back soon\n"));
      }

      return bob.content("run.py")?.startsWith("# back soon\n");
    }).catch((error: Error) => {
      throw new Error(
        `${error.message}; the document is ${JSON.stringify(idleDocument.getText())}, ` +
          `the teammate has ${JSON.stringify(bob.content("run.py"))}, canEdit=${client.canEdit}`
      );
    });
    assert.equal(idleDocument.isDirty, true);

    // Bob asks, and Alice does nothing more.
    bob.send({ type: "request_control" });
    await until("the countdown to reach this window", () => client.controlCountdown?.requester === "Bob");
    await until("control to pass to the teammate", () => client.state?.currentController === "Bob", 15_000);

    const idleTimeline = bob.state?.controlTimeline || [];

    assert.equal(idleTimeline[idleTimeline.length - 1]?.type, "idle_transferred");
    assert.equal(bob.content("run.py")?.startsWith("# back soon\n"), true, "nothing typed is lost");
    await until("the document to be clean after losing control", () => !idleDocument.isDirty);
    await until("the countdown to end", () => client.controlCountdown === null);
    step("standing idle while a teammate asks passes control to them, documents saved");

    // --- Cursors and pointing ----------------------------------------------------------------
    // The idle step left control with Bob. Alice shares her cursor and
    // approves Carol's request below, so Bob hands control back first.
    bob.send({ type: "give_control", targetUserName: "Alice" });
    await until("control to come back", () => client.canEdit);
    await until("files to be writable again", async () =>
      (await fs.stat(at("run.py"))).permissions === undefined
    );
    await until("the room to be declared writable again", () => fs.isWritableFileSystem("icpc-room") === true);

    // How they are drawn cannot be read back, but drawing must not fail:
    // the client logs a listener that throws, and this collects those.
    const drawingErrors: unknown[] = [];
    const logError = console.error;

    console.error = (...args: unknown[]) => {
      if (String(args[0]).includes("listener failed")) drawingErrors.push(args[1]);
      logError(...args);
    };

    // Carol's client understands "presence"; Bob's announces nothing.
    await carol.join("Carol", ["presence"]);

    const pointingEditor = await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(at("run.py"))
    );

    pointingEditor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(1, 5));
    await until("Alice's cursor to reach Carol", () =>
      carol.messages.some(
        (message) =>
          message.type === "cursor_updated" &&
          message.userName === "Alice" &&
          message.path === "run.py" &&
          message.selections[0]?.head.line === 1 &&
          message.selections[0]?.head.ch === 5
      )
    );

    await vscode.commands.executeCommand("icpcLive.pointHere");
    await until("Alice's pointer to reach Carol", () =>
      carol.messages.some(
        (message) =>
          message.type === "pointed" &&
          message.userName === "Alice" &&
          message.startLine === 1 &&
          message.endLine === 1
      )
    );
    assert.ok(
      api.presence().pointers.some((pointer) => pointer.userName === "Alice"),
      "Alice sees her own pointer"
    );
    assert.equal(
      bob.messages.some((message) => message.type === "cursor_updated" || message.type === "pointed"),
      false,
      "a client that announced nothing gets neither"
    );

    // Carol takes the keyboard: her cursor and her pointer appear for Alice.
    carol.send({ type: "request_control" });
    await until("Carol's request to arrive", () => client.state?.controlRequests.includes("Carol"));
    await vscode.commands.executeCommand("icpcLive.approveControl");
    await until("control to move to Carol", () => client.state?.currentController === "Carol");

    carol.send({
      type: "update_cursor",
      path: "run.py",
      selections: [{ anchor: { line: 0, ch: 3 }, head: { line: 0, ch: 7 } }],
    });
    await until("Carol's cursor in the extension's presence state", () => {
      const cursor = api.presence().cursor;

      return cursor?.userName === "Carol" && cursor.path === "run.py" && cursor.selections[0]?.head.ch === 7;
    });

    carol.send({ type: "point", path: "run.py", startLine: 0, endLine: 1 });
    await until("Carol's pointer in the extension's presence state", () =>
      api
        .presence()
        .pointers.some((pointer) => pointer.userName === "Carol" && pointer.startLine === 0 && pointer.endLine === 1)
    );

    // Long enough for the pointers to fade and be removed again.
    await until("the pointers to expire", () => api.presence().pointers.length === 0, 8000);
    console.error = logError;
    assert.deepEqual(drawingErrors, [], "drawing cursors and pointers must not throw");
    step("cursors and pointers reach teammates both ways; Point Here points at the selected line");

    console.log(`\n  ${steps.length} steps passed in real VS Code ${vscode.version}`);
  } catch (error) {
    console.error(`\n  ✗ failed after ${steps.length} step(s):`, error);
    throw error;
  } finally {
    bob.close();
    carol.close();
  }
}
