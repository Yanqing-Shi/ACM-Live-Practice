# Changelog

## 0.3.0

- Runs, tests, stress tests and interactive runs work for `.js`, `.pl`, `.rb`, `.php`, `.pike`, `.pas`, `.rs` and `.go` files as well (JavaScript, Perl, Ruby, PHP, Pike, Pascal, Rust and Go), on servers that run them. An older server says it cannot run such a file.
- Warns you when the contest clock reaches 60, 15, 5 and 1 minutes left and when time is up. Choose the minutes with the `icpcLive.clockAlerts` setting; an empty list turns the warnings off. The status-bar clock turns yellow in the last five minutes.
- Tells the server its version and which optional protocol features it understands, so newer servers can add features without breaking this extension, and this extension can use them only where the server has them.
- Each version's `.vsix` is published on the project's GitHub Releases page, so it no longer has to be built or passed around by hand.
- The member with control can give it to a teammate who has not asked: the key button next to their name in the **Members** view, the room menu in the status bar, or **ICPC Live: Give Control to Teammate**. What you typed is sent and saved first. Needs a server that supports it.
- Any member can lock the room against newcomers: **Lock room** in the room menu, or **ICPC Live: Lock Room**. The Room view shows **Room locked** (click to unlock), and Leave Room warns that you could not get back in. Someone refused by a locked room is told so at once. Needs a server that supports it.
- On servers with coach seats, **Join Room** asks whether you join as a member of the team or as a coach. A coach watches without taking a team seat: no Request Control, no room lock, and "coach" next to their name in the **Members** view.
- On servers that pass control on from an idle controller, a member who asked sees when control comes to them next to the title of the **ICPC Live** section under the file tree, and the controller sees the countdown on the request. Shortly before control passes, what you typed is saved, as when you hand it over yourself. If control passed while you were idle, a notification says so and offers to ask for it back.
- Imports a problem's sample tests from the Competitive Companion browser extension: click its button on the problem page, pick a folder in VS Code, and the samples are added to the room for everyone as `1.in`, `1.ans`, `2.in`, `2.ans`, and so on. Only the member with control can import. New settings: `icpcLive.companion.enabled` and `icpcLive.companion.port` (default 4244, which is in Competitive Companion's own list).
- See the controller's cursor and selection in your editors, in their colour, with their name on hover. While `icpcLive.followController` is on, the editor scrolls to keep their cursor in view. Your own cursor is shown to the others while you hold control.
- **ICPC Live: Point Here** (in the editor's right-click menu) highlights the selected lines for everyone for a few seconds. When a teammate points at a file you are not looking at, a notification offers to show it. Needs a server with this feature.
- Room updates no longer carry the output of every run in Run History, which kept them large in a long session. A run's output is loaded from the server the first time you open it, then kept. With an older server, Run History works as before.
- Right-click a run in Run History for **Show Source**, the file as that run used it, and **Restore File**, which puts it back for the whole team or next to it as a copy (needs control).
- **ICPC Live: Show Review** (also on the Run History title bar) opens a report of who had the keyboard and for how long, and every run with its verdict and time.
- With a server that has the compile cache, running unchanged code again skips the compiler, and the run's output says so.
- **Run Tests** (`Ctrl+Shift+Enter`, or the Run menu in the editor title) runs every sample test next to the open solution: `1.in` with the input and `1.ans` with the expected output, and so on. The new **Tests** view shows everyone in the room a verdict per test; click a test to compare the expected and the actual output side by side. Needs a server with sample tests.
- **Stop Run**: while something runs, the run button in the editor title turns into a stop button (also **ICPC Live: Stop Run** and the room menu). It stops the room's program or test run, even one waiting for a free runner, and everyone sees who stopped it. Needs a server that can stop runs.
- **Stress Test** (the editor title's Run menu, the palette or the room menu) looks for an input on which the open solution and a brute force disagree: the server runs `gen.*` with seed after seed and gives what it prints to `brute.*` and the solution (you choose the programs when they are not named that way). A notification shows the progress, and cancelling it stops the search. The failing case is saved next to the solution as `stress.in`, `stress.ans` and `stress.out`; **Compare the Stress Test Case** opens the two outputs side by side. Needs a server with stress tests.
- **Run Settings** (the gear item in the status bar, or **ICPC Live: Run Settings…**): the member with control chooses the room's C++ standard, C++17, C++20 or C++23, a release or debug build for C and C++, CPython or PyPy for Python where the server has PyPy, and the time limit. A debug build stops at an out-of-bounds access or a signed overflow and shows where. Everyone sees the settings in the status bar, and every run, test run and stress test uses them and says in its output what the program ran as. Needs a server with run settings.
- **Run Interactive** (the editor title's Run menu, the palette or the room menu) runs the open solution against `interactor.*` next to it on each sample test: the interactor gets the test's `.in` file as its first argument, talks to the solution, and accepts with exit code 0. Run Tests does the same when there is an interactor. The Tests view shows the verdicts, and clicking a test opens its conversation. Needs a server with interactive problems.
- **Live output**: while a program runs, the **ICPC Live** output panel shows what it prints, for everyone in the room, and the final result replaces it when it ends. Output the program does not flush (`flush=True`, `endl`, `fflush`) still appears only at the end. A window that joins during a run sees what was printed so far. Needs a server with live output.

## 0.2.3

- Without control, the Explorer's New File, New Folder, Rename and Delete are greyed out. Before, you could type a name and were only refused on confirming.
- Typing in a locked editor now explains why and offers Request Control.

## 0.2.2

- **Request Control** is now next to the file tree: a key button in the Explorer's folder header, and an "ICPC Live" section in the Explorer side bar with a Request Control button and who has control. The section opens by itself when you join.
- A read-only room file shows a **Request Control** button at the top right of the editor.
- The status bar item is highlighted while you cannot edit.
- The member with control sees pending requests in the same Explorer section, with Give Control and Decline buttons.

## 0.2.1

- Each member now has their own window: the room folder is named after the team code and your name, for example `ZNA-MR7 (Alice)`. Joining the same room under a second name from the same VS Code opens a second window instead of sending you back to the first.
- Your name is shown in the window title, the Explorer, the status bar and the Room view.

## 0.2.0

- The room now opens as the window's folder: files are in VS Code's own Explorer, with its New File and New Folder buttons, inline rename, delete, and indentation.
- Typing is shared live without saving; saving no longer happens automatically.
- Files are locked by VS Code while you do not hold control or are offline.
- Your editor follows the file the controller switches to.
- Program input opens as an editor tab.
- Contest clock in the status bar, with any length from 1 minute to 30 days.
- Reconnects on its own and keeps your seat.
- `Ctrl+Enter` and an editor-title button run the open file.
- Ships as a single bundled file; `npm run package` builds an installable `.vsix`.
- Removed the separate workspace tree and the Room Actions panel.

## 0.1.0

- Works with the reworked server: team codes, per-seat session tokens (kept across restarts), and per-file update messages.
- Edits carry sequence numbers, so a room update that is older than your typing no longer replaces it.
- Create Room and the Room Actions view (added after 0.0.1 without a changelog entry).

## 0.0.1

- Initial VS Code extension skeleton.
- Added room join, workspace tree, members tree, virtual file system, and basic room commands.
