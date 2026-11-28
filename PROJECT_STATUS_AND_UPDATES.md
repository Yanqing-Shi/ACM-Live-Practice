# ICPC Live: project status

Last updated: 2026-11-28

## Where things stand

The project was restarted in November 2026 to turn the May prototype into something a team can use: open a URL, enter a team code, start a contest. The web app is the primary client.

| Area | State |
| --- | --- |
| Team codes and session tokens | Done. Names cannot be taken over; a refresh or reconnect resumes the seat. |
| Server lock-down | Done. HTTP export needs a member token, import needs the controller, listing, deletion and unlocking need an admin token; messages are validated and size-capped; joins and room creation are rate limited. |
| Sync protocol | Done. Edits go to other members only, with per-connection acknowledgements so the typist's text is never rolled back. Room updates list runs without their output for clients that support it; a run's output is fetched (member token required) when it is opened. |
| Web app | Done. React + Vite, replaces the old `frontend/` test page. Files and folders are created and renamed inline in the tree. Run tests shows every member a verdict per sample test, with expected and actual output side by side. Stress test (a dialog for the generator, brute force, budget and seed) and a Stress tab with live progress and the saved case. The Output tab shows a program's output while it runs. With an interactor next to the solution, Run tests becomes Run interactive, and the Tests tab shows each test's conversation. |
| Contest clock | Done. Any length from 1 minute to 30 days; any member can set, start, end and reset it. |
| Runner | Reworked behind an executor interface with output caps, a run queue, and verdicts. Runs C, C++, Python, Java and (opt-in) Kotlin, and since 2026-11-28 the rest of what Codeforces contestants use: JavaScript (with Codeforces' V8 `readline()` and `print()`), Perl, Ruby, PHP, Pike, Free Pascal, Rust and Go; each was tested with its real toolchain outside the sandbox, and inside it waits for the container checks below. Running unchanged code again reuses the compiled program (compile cache, per room); in the sandbox this waits for the container checks below. The image precompiles `bits/stdc++.h` for C++ compiles (not built yet, like the rest of the image). The server runs a folder's sample tests (`1.in` with `1.ans`) as one job: one build, a verdict and the first difference per test. The controller can stop a job, queued or running; it is also stopped when everyone leaves the room. A run's output is sent to everyone while it runs (what the program flushes, in batches at most every 100 ms; a member who joins mid-run gets what was printed so far). Interactive problems run as a test run: the solution and `interactor.*` start together, each one's output piped into the other's input, the interactor's exit code decides, and each test keeps its conversation; inside the sandbox this waits for the container checks. The server stress tests a solution (generator, brute force and solution in a loop until the outputs differ; the failing case is saved as `stress.in`, `stress.ans` and `stress.out`): about 90 to 115 iterations a second with C and 11 to 15 with Python without the sandbox, not yet measured inside it. Each room has run settings, chosen by the controller in both clients: the C++ standard (17, 20 or 23), a release or debug (sanitizer) build for C and C++, CPython or PyPy for Python, and the time limit (up to `RUN_TIME_LIMIT_MAX_MS`), used by every run, test run, interactive run and stress test and named in its output. Killing a stopped program, debug builds and PyPy inside the sandbox wait for the container checks. |
| Sandbox (nsjail) | **Written, not yet run.** A CI job that runs its hostile-program suite in the real container exists but has not run yet. See below. |
| Deployment | Docker Compose + Caddy files written; the image is based on Debian trixie (GCC 14, Python 3.13, OpenJDK 21, and the toolchains of the eight added languages: about 0.85 GB more, 0.8 GB of Debian packages by their listed sizes plus Go's 45 MB precompiled standard library). **Never built**; the CI sandbox job builds the image once it runs. |
| VS Code extension | Rebuilt in 0.2.0 (now 0.3.0): the room opens as the window's folder in the Explorer. Run Tests and a Tests view for sample tests, Stop Run, Stress Test, Run Settings, live output in the output panel and Run Interactive are new in 0.3.0. Tested automatically inside a real VS Code on Linux. Packaged as a `.vsix`; not on the Marketplace. A tag `v<version>` publishes the `.vsix` as a GitHub Release (workflow written; no release yet). |
| CI | Runs on every pull request and on pushes to `main`, and by hand on any branch: unit tests, end-to-end tests in Chromium, Firefox and WebKit, and the extension inside a real VS Code. Green since 2026-11-16 with Chromium only; Firefox, WebKit and a fourth job, the sandbox in the real container, have not run in CI yet. |

## Not verified yet

These are the things to check before relying on them:

1. **The sandbox and the Docker image.** Docker was not available where this was built. This includes the eight languages added on 2026-11-28: their packages, Go's precompiled standard library, and each of them running in the jail (the integration suite has a test for each). The CI `sandbox` job builds the image, runs the hostile-program suite in it, and runs one program through the started server; it exists but has not run yet. Follow the checklist in [docs/sandbox.md](./docs/sandbox.md). Until it passes, code execution is effectively unsandboxed.
2. **Parts of the VS Code extension.** File operations, typing, hand-over, Run with live output, Run Tests, Stop Run, Stress Test, Run Settings, Run Interactive, cursors and pointing, Join Room and importing samples sent the way Competitive Companion sends them are tested inside VS Code 1.147 on Linux. Not covered: how a teammate's cursor and pointers are drawn (VS Code cannot read decorations back, so only what the extension knows is checked), the input prompts and menus, a real browser with Competitive Companion, Windows and macOS, VS Code connected to WSL or SSH, and the installed `.vsix` outside a development host.
3. **Tunnels.** Cloudflare Quick Tunnel and Tailscale Funnel are documented as free hosting options but have not been tried with this app.
4. **Java and Kotlin runs.** Their tests are skipped on machines without `javac` / `kotlinc`, including the one this was built on. GitHub's Ubuntu runners list both compilers in their installed software, so CI should run these tests (outside the sandbox) rather than skip them. Not confirmed: the job log, visible only to the repository owner, says which. Running them inside the sandbox is part of item 1.

## Decisions on record

- Web first, then the VS Code extension as an equal client (rebuilt 2026-11-14). Members can mix both in one room.
- In VS Code the room is the window's folder, served by a file system provider, so the Explorer is VS Code's own. Code still runs on the server.
- No accounts: a team code plus a per-seat token issued by the server.
- Problems and judging stay on the external judge. The app times a contest; it knows nothing about problems and does not judge.
- No problem board. A list of problems with status and assignees was built and then removed (2026-11-14): without importing a contest it was a template to fill in by hand, and the team only needs an empty workspace. Rooms saved with a board still load; the board is dropped.
- A new room is an empty workspace. Nothing is pre-created.
- Any member may set, start, end and reset the contest clock. Only the controller touches the workspace.
- Any member of the team may lock a room against new names, and unlock it. The lock never removes anyone; members with a seat can always come back. It clears when the last member leaves, and the admin token can unlock a room whose members lost their seats.
- A coach seat watches without taking one of the team's seats (`ICPC_MAX_ROOM_COACHES`, 2 by default) and never holds control: a coach cannot ask for it or be given it, and cannot lock or unlock the room, but may operate the clock. A seat keeps its role for good. Without accounts it is a self-chosen restriction, not a security boundary.
- Editing is paused while a client is disconnected, so nothing can be typed and then lost if control moved on.
- A controller who stays idle while a teammate asks loses control to the first requester: after 60 seconds without any action, and never sooner than 10 seconds after the request or while code runs (`ICPC_IDLE_HANDOVER_MS`; 0 turns it off). It applies to extension builds from before the feature too, for which mostly their typing counts as activity.
- The controller's cursor and pointing at lines are never saved: the server keeps the last cursor in memory for members who join, forgets it when control moves, and relays a pointer without keeping it. Any member may point, a coach too.
- Hosting: no spend for now. Own PC plus a free tunnel; a paid host is chosen later.
- The extension stays outside the npm workspace (it has its own `package-lock.json`) because VS Code packaging does not handle hoisted dependencies.

## Roadmap

Planned on 2026-11-21. Each item is reviewed and merged as its own pull request (or a few, where noted); the order is a suggestion.

Foundations

- A1. Refresh this document.
- A2. Run the sandbox's hostile-program suite in CI, inside the real container, and fix what it finds.
- A3. Move the image to Debian trixie (GCC 14, Python 3.13, OpenJDK 21).
- A4. Capability handshake between clients and server, and a permission rule for every message type.
- A5. Lint in CI.
- A6. Release workflow that attaches the extension's `.vsix` to a GitHub Release.
- A7. End-to-end tests on Firefox and WebKit as well as Chromium.

The run loop

- B1. Compile cache, and a precompiled `bits/stdc++.h` in the image.
- B2. Sample tests as plain files (`1.in`, `1.ans`): run all, verdict and difference per test.
- B3. Import samples from the Competitive Companion browser extension (VS Code).
- B4. Stop a run.
- B5. Stress testing: generator, brute force and solution in a loop until the outputs differ.
- B6. Run settings per room: C++ standard, debug build with sanitizers, PyPy, time limit.
- B7. Live output while a program runs.
- B8. Interactive problems: the solution against a team-written interactor.
- B9. The languages Codeforces contestants use beyond the first five: JavaScript, Perl, Ruby, PHP, Pike, Free Pascal, Rust and Go (added 2026-11-28).

Teamwork

- C1. Hand control to a teammate without waiting for a request.
- C2. Smaller room updates: run summaries instead of full outputs.
- C3. Show the controller's cursor; let anyone point at lines.
- C4. Hand control over automatically when the controller is idle and someone asks.
- C5. Lock a room against new members.
- C6. A read-only coach seat.
- C7. Review after a contest: keyboard time per member, runs over time, restore a file as of a run.

Smaller improvements

- D1. Editor settings per user (font size, tab size, word wrap, Vim keys).
- D2. File tree: upload, duplicate, download, drag to move.
- D3. Clock alerts and the remaining time in the browser tab title.

Not planned: accounts, a problem board (see the decision above), Marketplace publishing.

## Working on it

Commands are in the [README](./README.md). The invariant to protect in any change: the controller rule is enforced by the server (`backend/src/permissions.ts`, checked for every message in `backend/src/roomWebSocket.ts`), never only by the clients.
