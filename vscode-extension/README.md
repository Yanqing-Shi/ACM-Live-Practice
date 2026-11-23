# ICPC Live for VS Code

Join an ICPC Live team room from VS Code. The room opens as the window's folder, so the shared workspace is in the normal Explorer and behaves like any other folder.

One member at a time holds control and can edit and run code. Everyone else sees the text as it is typed and can ask for control.

## Using it

1. Install the extension (see below) and click the **ICPC Live** icon in the activity bar.
2. Choose **Join Room** (or **Create Room**), enter the server address, the team code, and your name. If the server has coach seats, Join Room then asks whether you join as a member of the team or as a coach, who watches without taking a team seat and never holds control.
3. The room opens in a new window. If the current window has no folder open, it is reused.

The window says who you are: its folder is named after the team code and your name, for example `ZNA-MR7 (Alice)`, and the status bar starts with your name.

To try a room with several members on one computer, run **Join Room** again with the same team code and a different name. Each name gets its own window. A browser tab on the web app works as another member too.

In the room window:

| To do this | Do this |
| --- | --- |
| Create, rename, delete files and folders | Use the Explorer as usual: New File, New Folder, F2, Delete. Only possible while you hold control. |
| See what the controller types | Just watch: open files update as they type, their cursor and selection are drawn in their colour (hover for the name), and your editor follows the file they switch to and keeps their cursor in view (`icpcLive.followController`). |
| Point at lines for everyone | Select them (or put the cursor on one) and choose **ICPC Live: Point Here** in the editor's right-click menu. Everyone sees the lines highlighted with your name for a few seconds. If a teammate points at a file you do not have open, a notification offers **Show**. |
| Ask for control | Click **Request Control** in the **ICPC Live** section under the file tree, the key button in the Explorer's folder header, or the **Request Control** button at the top right of a read-only editor. If the teammate with control stays idle, control passes to you by itself; the time left is shown next to the section's title. |
| Give control away | Answer the notification, or use the buttons on the request in the **ICPC Live** section under the file tree. To give it to someone who has not asked, click the key button next to their name in the **Members** view. While someone is asking, doing nothing for a while also gives it to them (a minute by default); typing, running code or **Decline** keeps it. |
| Run the open file | `Ctrl+Enter`, the ▶ button in the editor title, or **ICPC Live: Run File**. Output appears in the **ICPC Live** output panel, for everyone, while the program runs: its error output and whatever it flushes (`flush=True`, `endl`, `fflush`). Unflushed output appears when it exits, with the complete result. |
| Stop a run | While something runs, the ▶ button in the editor title becomes a stop button: click it, or use **ICPC Live: Stop Run**. It stops the program or the test run for the whole room, whoever started it. Needs control. |
| Run the sample tests | Put `1.in` (the input) and `1.ans` (the expected output) next to the solution, and so on for more tests. Then `Ctrl+Shift+Enter`, **Run Tests** in the editor title's Run menu, or **ICPC Live: Run Tests**. The **Tests** view in the ICPC Live side bar shows a verdict per test to everyone; click a test to compare the expected and the actual output. |
| Run an interactive problem | Put the interactor next to the solution as `interactor.py` (or `.cpp`, …): it gets each test's `.in` file as its first argument, talks to the solution through their standard input and output, and exits with 0 to accept. Then **Run Tests** (it runs interactively when there is an interactor) or **ICPC Live: Run Interactive** (also in the editor title's Run menu). The **Tests** view shows the verdicts; click a test to read its conversation. Both programs must flush after each line. |
| Stress test the solution | Put `gen.py` (or `gen.cpp`, …: prints one random input and uses its first argument as the random seed) and `brute.py` (a simple, slow solution you trust) next to the solution. Then **Stress Test** in the editor title's Run menu, or **ICPC Live: Stress Test**. The server tries seed after seed for 10 seconds; cancelling the notification stops it. A failing case is saved as `stress.in`, `stress.ans` and `stress.out` next to the solution, so Run Tests checks a fix; **ICPC Live: Compare the Stress Test Case** shows both outputs side by side. Budget and first seed can be set in the web app. |
| Choose the C++ standard, a debug build, PyPy, or the time limit | Click the gear item in the status bar (it shows the room's settings, for example `C++17 · release · 3 s`), or **ICPC Live: Run Settings…**. A debug build runs C and C++ with sanitizers that stop at an out-of-bounds access or an overflow and show where. PyPy, where the server has it, runs Python files instead of CPython. Only the member with control can change the settings; every run, test run and stress test in the room uses them. |
| Type the program's input | **ICPC Live: Edit Program Input** opens it as a tab beside the code. |
| Use `input.in` instead | **ICPC Live: Choose Input Source**. |
| Set or start the contest clock | Click the clock in the status bar. Lengths like `5h`, `2h30m`, `2:30` or `150` (minutes) are accepted. |
| Get warned before the end | A warning appears at 60, 15, 5 and 1 minutes left and when time is up, and the status-bar clock turns yellow in the last five minutes. Change the minutes with `icpcLive.clockAlerts`; an empty list turns the warnings off. |
| Add a problem's sample tests | While you hold control, click Competitive Companion's button on the problem page. See [Sample tests from Competitive Companion](#sample-tests-from-competitive-companion). |
| See an earlier run | Click it in **Run History** for its output. Right-click it for **Show Source**, the file as that run used it, or **Restore File** to put that file back (or a copy next to it) while you hold control. |
| Look back after practice | **ICPC Live: Show Review**, or the graph button on **Run History**: who had the keyboard and for how long, and every run with its verdict. |
| Invite teammates | **ICPC Live: Copy Invite Link**. They can join from a browser or from VS Code. |
| Keep newcomers out | Click the status bar item for the room menu and choose **Lock room** (or **ICPC Live: Lock Room**). Nobody new can join with the code; teammates with a seat can still come back. **Room locked** in the Room view, or **Unlock room** in the same menu, opens it again. Any member of the team can do both; a coach cannot. |

While you do not hold control, the room is read-only: VS Code greys out New File, New Folder, Rename and Delete in the Explorer and locks the editors, and the server refuses changes in any case.

Typing is shared live, without saving. `Ctrl+S` works as usual and only clears the unsaved marker. Editing is paused while the connection is down; your seat is kept and editing resumes when it is back.

## Sample tests from Competitive Companion

With the [Competitive Companion](https://github.com/jmerle/competitive-companion) browser extension, one click on a problem page puts the problem's sample tests into the room:

1. Install Competitive Companion in your browser. Nothing needs to be set up in it.
2. In the room window, hold control.
3. On the judge's site, open the problem and click Competitive Companion's green plus button.
4. Switch to VS Code and pick the folder for the samples. The first choice is the folder of the open file, which is where tests are run from. Next comes a new folder named after the problem, for example `A` for "A. Watermelon". When a whole contest is sent at once, or no file is open, the folder named after the problem comes first.

The samples become files in that folder, created for everyone like any new file: `1.in` and `1.ans` (input and expected output), then `2.in` and `2.ans`, and so on. Line endings become `\n`, blank lines at the end are dropped, and every file ends with one newline; nothing else is changed. If tests with these names are already there, VS Code asks whether to replace them or to keep them and number the new ones after the existing ones.

- Only the member with control can import. Anyone else who sends a problem is told who has control, and nothing is imported.
- Interactive problems are not imported: their samples are an exchange with the judge's program, not an input and an output.
- A problem can have at most 50 samples, the most that are run in one folder.

Settings: `icpcLive.companion.enabled` (on by default) and `icpcLive.companion.port` (4244 by default). Changes take effect at once.

**Why port 4244.** Competitive Companion sends each problem to a fixed list of ports on your computer, the ones the tools that work with it listen on, plus any ports added in its settings. Every program listening on one of them gets the problem. 4244 is on that list, so nothing needs to be set up. It belongs to Hightail, a stand-alone tester that is no longer developed, so it is the port least likely to be taken. The ports of VS Code extensions were avoided because those would run next to this one: 27121 (Competitive Programming Helper), 1327 (Fast Olympic Coding) and 10042 (acmX). If another program does have the port, VS Code says so. Then choose another port in `icpcLive.companion.port` and add the same port under **Custom ports** in Competitive Companion's settings.

Limits:

- The browser must be on the same computer as VS Code: the extension only accepts connections from this computer (it listens on `127.0.0.1`).
- The web app cannot receive problems, because a web page cannot listen for them. Teammates using the browser see the files as soon as they are created.
- Only one window per computer can listen on the port. With two room windows open, the second says the port is in use.
- VS Code connected to WSL or SSH: a room window is a local window (see [Install](#install)), so the extension, and the port it listens on, are on the computer your browser runs on.
- Only what Competitive Companion sends is accepted: a POST of JSON, at most 1 MB. Requests from web pages are refused.

## Install

There is no Marketplace listing. Download `icpc-live-vscode-<version>.vsix` from the [latest release](https://github.com/Yanqing-Shi/ACM-Live-Practice/releases/latest) on GitHub, then run **Extensions: Install from VSIX…** in VS Code and choose the file, or install it from a terminal:

```sh
code --install-extension icpc-live-vscode-0.2.3.vsix
```

To build the package yourself instead:

```sh
cd vscode-extension
npm install
npm run package          # writes icpc-live-vscode-<version>.vsix
```

If you use VS Code connected to WSL or SSH, install the extension on the local side (run the command from a Windows or macOS terminal, or use **Install from VSIX…** in a local window). A room window is a local window, so an extension installed only inside WSL is not available to it.

## Development

```sh
npm install
npm test                 # unit tests, including the client against the real server
npm run test:vscode      # starts a real VS Code and drives the extension in it
```

`npm test` and `npm run test:vscode` need the backend built first (`npm run build -w backend` in the repository root); `npm run test:vscode` from the root does that for you. The VS Code test downloads VS Code on first use and runs under `xvfb-run` on Linux, so no window appears. Set `ICPC_LIVE_TEST_HEADFUL=1` to watch it.

Press `F5` in this folder to start an Extension Development Host. Use `npm run watch` to rebuild on change.

### Releasing

Raise `version` in `package.json` and turn `## Unreleased` in `CHANGELOG.md` into a heading with that version. Once that is merged, tag the commit and push the tag:

```sh
git tag v0.2.4
git push origin v0.2.4
```

The Release workflow (`.github/workflows/release.yml`) checks that the tag is `v` plus the version in `package.json`, packages the extension, and publishes a GitHub Release with the `.vsix` attached and that version's changelog section as its notes. A pull request that changes the extension gets the `.vsix` as a workflow artifact.

### How it works

| File | Role |
| --- | --- |
| `src/roomClient.ts` | The connection: join with a saved seat token, reconnect, acknowledged edits. No VS Code dependency. |
| `src/roomFileSystemProvider.ts` | Serves the room as the `icpc-room://` file system behind the Explorer, and the program input as a one-file file system. |
| `src/extension.ts` | Commands, live typing sync, following the controller, control hand-over. |
| `src/presence.ts` | The controller's cursor and the pointers to show, and the position helpers. No VS Code dependency. |
| `src/presenceDecorations.ts` | Draws that cursor and those pointers as editor decorations. |
| `src/views.ts` | Side-bar views and status bar. |
| `src/companion.ts` | Reads what Competitive Companion sends and plans the `1.in` and `1.ans` files. No VS Code dependency. |
| `src/companionListener.ts` | The HTTP listener on `127.0.0.1` that Competitive Companion sends problems to. No VS Code dependency. |
| `src/testResults.ts` | Sample test results: merging the server's messages, and the lines of the Tests view. No VS Code dependency. |
| `src/stressResults.ts` | Stress tests: finding `gen.*` and `brute.*`, merging progress, the texts shown. No VS Code dependency. |
| `src/runSettings.ts` | The room's run settings: reading them, the status bar text, the choices of the Run Settings picker. No VS Code dependency. |
| `src/protocol.ts` | Copy of `backend/src/protocol.ts`; a test fails if they differ. |

## Not verified

Automated tests cover the Explorer-level file operations, live typing, saving, control hand-over, read-only locking, following, Run, Run Tests with the Tests view and its comparison, Stop Run with live output, Stress Test with its comparison, Run Interactive with its conversation, Run Settings with its status bar item, cursors and pointing (what the extension knows, not how it is drawn), Join Room opening a new window, including two members joining one room from the same VS Code, and importing samples sent the way Competitive Companion sends them, all in VS Code 1.146 on Linux. These have not been tried by hand or tested automatically:

- how the teammate's cursor, selection and pointers look in the editor, and the **Show** notification;
- the input prompts of **Join Room** and **Create Room**, the clock menu, and the room menu;
- a real browser with Competitive Companion sending a problem, and the folder and replace questions of an import (the tests answer them through a hook);
- VS Code on Windows or macOS, and VS Code connected to WSL or SSH;
- the installed `.vsix` in a normal (non-development) VS Code window.
