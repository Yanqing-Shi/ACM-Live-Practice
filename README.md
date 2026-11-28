# ICPC Live

A shared "one computer" for an ICPC or UCup team practising remotely.

Three people open the same link, enter a team code, and work in one workspace. Only one of them at a time, the **controller**, can edit files and run code. Everyone else sees every keystroke live and can ask for control. A shared clock counts down the contest.

## What it does

- **Team code, no accounts.** Create a room, share the 6-character code or the invite link.
- **One controller.** The server enforces it: observers cannot edit, run, or change input. Control passes on request, or the controller hands it to a teammate by clicking their name. A request does not wait forever on a controller who walked away: if they do nothing for a minute while someone asks (and at least 10 seconds after the request), control passes to whoever asked first. Both see the countdown; typing, running code or declining keeps the keyboard.
- **Shared editing.** Monaco editor, live for everyone. Each member picks their own font size, tab size, line wrapping and Vim keys (room menu, **Editor settings**); these stay in their browser.
- **See where the controller is, and point.** Observers see the controller's cursor and selection, and their editor scrolls along when the cursor leaves the view (scrolling by hand pauses that until Follow). Anyone, a coach too, can highlight lines for everyone for a few seconds: click a line number, or use **Point Here for Everyone** in the editor's right-click menu (in VS Code, **ICPC Live: Point Here**).
- **Run code.** C, C++, Python, Java, JavaScript, Perl, Ruby, PHP, Pike, Pascal, Rust and Go, and optionally Kotlin (see [Languages](#languages)), with typed input or an `input.in` file. Results show time and memory when the sandbox is on. While the program runs, everyone sees its error output and the output it flushes as it comes; output it keeps in its buffer (stdout to a pipe is block-buffered, as on a judge) appears when it exits, with the complete result. While something runs, the controller's Run button turns into **Stop**: it ends a program that hangs, or a run still waiting for a free runner, and everyone sees who stopped it.
- **Sample tests.** Put `1.in` (the input) and `1.ans` (the expected output) next to the solution, and so on for more tests, then press **Run tests** (`Ctrl+Shift+Enter`). The solution is compiled once and run on every test; everyone sees a verdict per test and the expected output beside the actual one. Outputs are compared token by token; letter case and numbers within 1e-6 pass as "approximately".
- **Interactive problems.** Put the interactor next to the solution as `interactor.py` (or `.cpp`, …): it gets each test's `.in` file as its first argument, talks to the solution through their standard input and output, and exits with 0 to accept (anything else is a wrong answer, with what it printed to stderr as the reason). **Run tests** then reads **Run interactive**: both programs run at the same time with each one's output piped into the other's input, once per test (or once with no input when the folder has no tests), and everyone sees the verdicts and each test's conversation. Both programs must flush after each line; when both end up waiting for each other, the verdict says so ("missing flush?").
- **Stress testing.** Put a generator (`gen.py` or `gen.cpp`, …, printing one random input from the seed given as its first argument) and a brute force (`brute.py`, …, a simple solution you trust) next to the solution and press **Stress test**. The server runs the generator with seed after seed and feeds both solutions until their outputs differ, for up to 10 seconds by default; everyone watches the progress in the Stress tab. The failing case is saved as `stress.in`, `stress.ans` and `stress.out`, which makes it a sample test for Run tests.
- **Run settings per room.** Beside Run, the controller chooses the C++ standard (C++17, C++20 or C++23), a release or debug build for C and C++, CPython or PyPy for Python (PyPy where the server has it), and the time limit. A debug build uses AddressSanitizer, UndefinedBehaviorSanitizer and libstdc++'s checks, so an out-of-bounds access or a signed overflow stops the program with a report saying where; it gets three times the time and more memory. Everyone sees the settings, every run, test run and stress test uses them, whichever client started it, and the output says what the program ran as, for example `[C++20, debug, time limit 9 s]`.
- **Empty workspace.** A new room has no files. The team creates the files and folders it wants, as on a contest machine. The file tree works like an editor's explorer: New File and New Folder buttons, names typed in place, nested entries indented, and rows dragged onto a folder to move them. Text files can be uploaded or dropped in from your computer (up to 256 KiB each, never overwriting), and files and folders can be duplicated; anyone can download a file.
- **Contest clock.** A countdown of any length, from 1 minute to 30 days, shown to everyone. Any member can set it, start it, end it, or reset it. While it runs, the browser tab shows the time left, and each member is alerted at 60, 15, 5 and 1 minutes left and when time is up (also as a desktop notification if they turn on **Notify me** in the clock).
- **Resilient seats.** Refreshing or briefly losing the connection keeps your name and, for 20 seconds, your control.
- **Room lock.** Once the team is in, any member of the team can lock the room from the room menu, so a leaked code lets nobody new in. Members who already have a seat can still come back; nobody inside is removed. The lock clears when the last member leaves.
- **Coach seat.** A coach joins with "Join as coach" and watches everything live without taking one of the team's seats. A coach never holds control and cannot ask for it or lock the room, but may use the contest clock. Without accounts this is a seat the coach chooses, not a security boundary.
- **Review.** After practice, see who had the keyboard and for how long, and every run on a time line with its verdict and the file as it was run. The member with control can restore that file, or a copy of it.
- **Export.** Download the workspace as a ZIP, or a JSON snapshot that can be imported again.

Problem statements and judging stay on Codeforces, QOJ, or wherever the contest lives. This app does not know about problems and does not judge submissions.

## Languages

A file's ending decides how it runs. The versions are those of the Docker image (Debian trixie); without the sandbox, whatever is installed runs. Sample tests, stress testing and interactive problems work in every language, and the helper programs (`gen.*`, `brute.*`, `interactor.*`) may be in any of them.

| Language | Ending | In the image | How it runs |
| --- | --- | --- | --- |
| C++ | `.cpp` | GCC 14 | `g++ -std=c++17 -O2` (the standard and a debug build are run settings) |
| C | `.c` | GCC 14 | `gcc -O2` (a debug build is a run setting) |
| Python | `.py` | Python 3.13, PyPy 7.3 | CPython, or PyPy as a run setting |
| Java | `.java` | OpenJDK 21 | `javac`, then the class named like the file, or `Main`. Java 8 code runs on it too. |
| Kotlin | `.kt` | when built in | Off in the sandbox unless enabled (`ENABLE_KOTLIN`): a compile needs about 1 GB |
| JavaScript | `.js` | Node.js 22 | Node, with Codeforces' V8 functions added: `readline()` returns the next input line (undefined at the end), `print()` writes a line and flushes, `write()` writes without a newline and, as on Codeforces, without flushing. Programs written for Codeforces' "JavaScript" or "Node.js" both run. |
| Perl | `.pl` | Perl 5.40 | `perl` |
| Ruby | `.rb` | Ruby 3.3 | `ruby` |
| PHP | `.php` | PHP 8.4 | `php` without a `php.ini`, without PHP's own memory limit (the run's applies), errors on stderr |
| Pike | `.pike` | Pike 8.0 | `pike` |
| Pascal | `.pas` | Free Pascal 3.2.2 | `fpc -O2`, in Free Pascal's default mode; `{$mode delphi}` or `{$mode objfpc}` at the top switches. Units (`uses`) and include files next to the program are found. |
| Rust | `.rs` | Rust 1.85 | `rustc --edition=2021 -O`; modules (`mod x;`) next to the program are found |
| Go | `.go` | Go 1.24 | One file, compiled against the standard library the image compiles once. It has the packages contest code uses: `bufio`, `bytes`, `cmp`, `container/*`, `encoding/binary`, `encoding/json`, `errors`, `fmt`, `hash/crc32`, `hash/fnv`, `io`, `io/ioutil`, `iter`, `log`, `maps`, `math`, `math/big`, `math/bits`, `math/cmplx`, `math/rand`, `math/rand/v2`, `os`, `reflect`, `regexp`, `runtime`, `runtime/debug`, `slices`, `sort`, `strconv`, `strings`, `sync`, `sync/atomic`, `text/tabwriter`, `time`, `unicode/*`. Importing another one is a compile error; the Dockerfile says how to include the whole library. |

Codeforces judges on Windows and this server runs Linux, so a few things differ even in the same language. For example `long` is 32 bits in C and C++ on Codeforces and 64 bits here.

## Run it locally

Requires Node.js 22 and, for running code, the compilers and interpreters you want: `g++`, `gcc`, `python3`, `javac`, `kotlinc`, `perl`, `ruby`, `php`, `pike`, `fpc`, `rustc`, `go`, and optionally `pypy3`. JavaScript runs on the server's own Node.

```sh
npm install
npm run build
npm start
```

Open http://localhost:3001, enter a name, and create a room. Open the invite link in two more browser windows to try it with three members.

In this mode submitted code runs **directly on your machine with no sandbox**. That is fine for yourself and people you trust. See [PUBLIC_DEPLOY.md](./PUBLIC_DEPLOY.md) before letting anyone else in.

### Development

```sh
npm run dev        # backend on :3001, restarts on change
npm run dev:web    # web app on :5173 with hot reload, proxied to the backend
```

Open http://localhost:5173.

### Tests

```sh
npm test                               # backend, web app, VS Code extension (unit)
npm run lint                           # ESLint over the whole repository
npx playwright install chromium firefox webkit   # once
npm run test:e2e                       # real browsers against the built app
npm run test:vscode                    # the extension inside a real VS Code
```

The extension has its own dependencies: run `npm ci --prefix vscode-extension` once before `npm test`.

The end-to-end tests run in Chromium, Firefox and WebKit, one after another. `npm run test:e2e -- --project=firefox` runs one of them. WebKit also needs system libraries, which `npx playwright install-deps webkit` installs (with sudo).

| Suite | Where | What it covers |
| --- | --- | --- |
| Backend | `backend/src/**/*.test.ts` | Rooms, seats and tokens, permissions, HTTP authorisation, contest clock, runner, sample tests, stress tests, run settings, live output, interactive problems, limits, persistence |
| Web | `web/src/lib/*.test.ts` | File tree, permissions, room state merging, run history, test and stress results, live output, interactive tests, run settings, review layout, contest clock, session storage, editor settings, cursor positions and pointers |
| Extension | `vscode-extension/src/test` | URI mapping, file-change diffing, clock, Competitive Companion's data and listener, run details and the review report, test and stress results, run settings, live output, interactive tests, and the client against the real server |
| Extension in VS Code | `vscode-extension/src/test-host` | A real VS Code with a room as its folder: Explorer file operations, live typing, saving, hand-over, read-only, Run, Run Tests, Stop with live output, Stress Test, Run Interactive, Run Settings, Run History, a run's source and restore, the review, Join Room, samples from Competitive Companion, cursors and pointing |
| End-to-end | `e2e/` | Chromium, Firefox and WebKit: join by code, edit, run, stop, sample tests, stress test, interactive tests, run settings, run history, hand over control, hand-over from an idle controller, contest clock, room lock, coach seat, file tree, editor settings, the controller's cursor and pointing, review and restore, refresh, typing under load, server restart |
| Sandbox | `backend/src/sandbox/sandbox.integration.test.ts` | Hostile programs against the real sandbox. Skipped unless run inside the container, as the CI `sandbox` job does. |

## Layout

```text
backend/           Node + Express + ws server (TypeScript)
  src/protocol.ts  Wire protocol, shared with the web app and the extension
  src/sandbox/     How submitted code is executed (direct or nsjail)
  sandbox/         nsjail config, seccomp policy, container entrypoint
web/               React + Vite web app
vscode-extension/  VS Code client for the same rooms
e2e/               Playwright tests
deploy/            Docker Compose and Caddy files
docs/              Design notes
```

## Configuration

All settings are environment variables read by the backend.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3001` | HTTP and WebSocket port |
| `ICPC_DATA_DIR` | `backend/data` | Where rooms are saved (`rooms/<code>.json`), with the output, input and source of their runs (`rooms/<code>.runs.jsonl`) |
| `RUNNER_MODE` | `direct`, or `nsjail` when `NODE_ENV=production` | How code runs. `direct` has no isolation and is refused in production unless `RUNNER_ALLOW_UNSANDBOXED=1`. |
| `RUN_TIME_LIMIT_MS` | `3000` | Default CPU time per run (1000 to 10000). A room may choose its own in the run settings. |
| `RUN_TIME_LIMIT_MAX_MS` | `10000` | The longest time limit a room may choose, debug builds' tripled limit included (at least `RUN_TIME_LIMIT_MS`, at most 60000). A room's saved limit above it is cut to it. A stress test's brute force always gets this much. |
| `RUN_MEMORY_LIMIT_MB` | `256` | Memory per run (sandbox only) |
| `RUN_DEBUG_MEMORY_LIMIT_MB` | `768` | Memory per run of a debug build, whose sanitizers need much more (sandbox only). At least `RUN_MEMORY_LIMIT_MB`, at most 4096, and never more than the container's memory limit divided by `RUN_MAX_CONCURRENT`, so that the runs that may happen at once fit in the container. A debug run also gets three times the room's time limit, up to `RUN_TIME_LIMIT_MAX_MS`. |
| `RUN_OUTPUT_LIMIT_BYTES` | `65536` | Output kept per stream before the run is stopped |
| `RUN_MAX_CONCURRENT` | `2` | Runs at once across all rooms; others queue |
| `STRESS_MAX_BUDGET_MS` | `30000` | The longest a stress test may search (1000 to 600000); a team asks for 10 seconds by default |
| `ENABLE_KOTLIN` | off | Allow Kotlin in the sandbox (needs about 1 GB to compile) |
| `ICPC_PCH_DIR` | `/usr/local/lib/icpc-pch` | Where C++ compiles look for a precompiled `bits/stdc++.h`, one folder per set of run settings. The Docker image builds one for C++17; elsewhere, build it with `node backend/dist/sandbox/buildPch.js <folder> [profile...]` and point this at the folder. With the sandbox it must be under `/usr`. |
| `ICPC_MAX_ROOM_MEMBERS` | `6` | Team seats per room |
| `ICPC_MAX_ROOM_COACHES` | `2` | Coach seats per room, on top of the team's (`0` allows no coaches) |
| `ICPC_CONTROLLER_GRACE_MS` | `20000` | How long a disconnected controller keeps control |
| `ICPC_IDLE_HANDOVER_MS` | `60000` | How long a connected controller may do nothing while a teammate asks for control before it passes to them (never sooner than 10 seconds after the request, never while code runs). `0` turns the hand-over off. Up to `3600000`. |
| `ICPC_ROOM_MAX_IDLE_DAYS` | `30` | Saved rooms untouched for longer are deleted |
| `ICPC_ROOM_CREATE_LIMIT` | `20` | New rooms one address may create in 10 minutes |
| `ICPC_RUN_DETAILS_MAX_BYTES` | `16777216` (16 MiB) | Largest run details file per room; the oldest runs' output, input and source are dropped beyond it |
| `TRUST_PROXY` | off | Set to `1` behind a reverse proxy or tunnel so rate limits see client addresses |
| `ADMIN_TOKEN` | unset | Enables the admin routes below for requests carrying this bearer token |
| `CORS_ALLOWED_ORIGINS` | none | Extra browser origins allowed to call the HTTP API |

Admin routes, with `Authorization: Bearer <ADMIN_TOKEN>` (without the token they answer 404):

| Route | What it does |
| --- | --- |
| `GET /rooms` | Lists loaded and saved rooms |
| `DELETE /rooms/:id` | Deletes a saved room nobody is in |
| `POST /rooms/:id/unlock` | Unlocks a locked room, loaded or saved, for example when its members cleared their browsers and lost their seats. Accepts the code as typed (`abc-def`). |

```sh
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://your-host/rooms/ABCDEF/unlock
```

## VS Code extension

`vscode-extension/` joins the same rooms from inside VS Code. The room opens as the window's folder, so files are in the normal Explorer; teammates can mix browser and VS Code freely. See [vscode-extension/README.md](./vscode-extension/README.md).

Teammates install the `.vsix` attached to the [latest release](https://github.com/Yanqing-Shi/ACM-Live-Practice/releases/latest); pushing a tag `v<version>` publishes a new one. To build and test it locally:

```sh
npm ci --prefix vscode-extension
npm run package:extension     # builds vscode-extension/icpc-live-vscode-<version>.vsix
npm run test:vscode           # drives the extension inside a real VS Code
```

## Status

See [PROJECT_STATUS_AND_UPDATES.md](./PROJECT_STATUS_AND_UPDATES.md), in particular the list of what has **not** been verified yet.
