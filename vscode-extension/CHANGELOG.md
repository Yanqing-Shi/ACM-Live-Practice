# Changelog

## Unreleased

- Tells the server its version and which optional protocol features it understands, so newer servers can add features without breaking this extension, and this extension can use them only where the server has them.
- With a server that has the compile cache, running unchanged code again skips the compiler, and the run's output says so.
- **Run Tests** (`Ctrl+Shift+Enter`, or the Run menu in the editor title) runs every sample test next to the open solution: `1.in` with the input and `1.ans` with the expected output, and so on. The new **Tests** view shows everyone in the room a verdict per test; click a test to compare the expected and the actual output side by side. Needs a server with sample tests.
- **Run Settings** (the gear item in the status bar, or **ICPC Live: Run Settings…**): the member with control chooses the room's C++ standard, C++17, C++20 or C++23, a release or debug build for C and C++, CPython or PyPy for Python where the server has PyPy, and the time limit. A debug build stops at an out-of-bounds access or a signed overflow and shows where. Everyone sees the settings in the status bar, and every run's output says what the program ran as. Needs a server with run settings.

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
