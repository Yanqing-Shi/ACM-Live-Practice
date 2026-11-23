# The sandbox

How submitted code is run, and what still has to be proven on a real host.

## Design

Each compile step and each run step is executed by [nsjail](https://github.com/google/nsjail) (tag 3.6), started by the server:

| Protection | How |
| --- | --- |
| No host files | The jail root is an empty tmpfs. Only `/usr` and a few `/etc` entries are mounted read-only, plus the run's own workspace (at `/box`) and its build directory with the compiled program (at `/build`). `/app` and the rooms data are never mounted. |
| No server secrets | The environment is cleared; only `PATH`, `HOME`, `TMPDIR`, `LANG` are set. |
| No network | New, empty network namespace; loopback stays down. |
| Time | Wall-clock timer in the server, plus `RLIMIT_CPU` and nsjail's own time limit as backstops. |
| Memory, processes | cgroup v2 `memory.max`, `memory.swap.max=0`, `pids.max` per step. |
| Output | The server stops the step when a stream exceeds the cap. |
| Disk | Run directories live on a tmpfs, so writes are charged to the memory limit; `RLIMIT_FSIZE` caps single files. |
| Kernel surface | Seccomp policy (`backend/sandbox/seccomp.kafel`) denies namespace creation, mounting, tracing, BPF, io_uring, and similar. |
| Tampering | While compiling, the workspace is read-only and the build directory is writable; while running it is the other way round. The program cannot modify its own binary, which later runs may reuse, and binaries are never copied back to the room. |
| Copy-back | Files a run wrote are read back by the server outside the jail. Symlinks are never followed, and count, size, depth and encoding are capped (`scanWorkspace` in `backend/src/workspace.ts`). |

Verdicts (`time_limit`, `memory_limit`, `output_limit`, `runtime_error`) are derived from counters of a per-step cgroup the server creates itself, because nsjail removes its own cgroup on exit and does not report why a process died.

The server process runs as the unprivileged `node` user. The container entrypoint (`backend/sandbox/entrypoint.sh`) runs as root only to delegate a cgroup subtree to that user, then drops all privileges.

The compilers and interpreters come from the image, which is based on Debian trixie (`node:22-trixie-slim`): GCC 14, Python 3.13 and OpenJDK 21, plus Kotlin when it is built in.

Code lives in `backend/src/sandbox/`: `executor.ts` (interface), `directExecutor.ts` (no isolation, for development), `nsjailExecutor.ts`, `supervise.ts` (what both executors do with the process: input, output cap, timer, stop), `languages.ts` (compile and run commands for each language and run setting), `build.ts` (the compile step), `buildCache.ts`, `limits.ts`, `runQueue.ts`. A room's run settings (`backend/src/runConfig.ts`) are captured with its files when a run is asked for, and every build of that job uses them.

A press of Run or Run tests is one job (`backend/src/runJob.ts`): one copy of the room's files in one workspace directory, and one slot of the run queue. A test run builds once and starts a separate jail for each test, all on that workspace, so a file one test writes is still there for the next; files are copied back to the room once, at the end. Between tests the job gives its slot to a room that is waiting and queues again behind it.

A stress test (`backend/src/stressTest.ts`) is one job too: it builds the generator, the brute force and the solution once, then starts three jails per iteration (generator, brute force, solution), all on one workspace, giving its slot to a waiting room between iterations. All three are built and run with the room's run settings. The generator gets 2 seconds and an output cap of the room's file size limit, the brute force the longest time limit a room may choose (`RUN_TIME_LIMIT_MAX_MS`, 10 seconds by default), the solution the room's time limit as in a run; a debug build gets the debug memory limit. Without the sandbox this machine managed about 90 to 115 iterations a second with C programs and 11 to 15 with Python; the benchmark in the integration suite reports the rate inside the sandbox.

While a program of an ordinary run runs, the executor passes on what it prints as it arrives (`ExecRequest.onOutput`, decoded so that a character split between two reads arrives whole, and only up to the output cap). The server sends it in batches, at most every 100 ms, as `run_output` to clients with capability `live_output` (`backend/src/liveOutput.ts`); the final `run_result` is still the whole output. A program's stdout to a pipe is block-buffered, as it is on a judge, so what it does not flush (`flush=True`, `endl`, `fflush`) appears only when it exits. There is no pseudo-terminal, by choice: a program must behave here as it will on the judge.

An interactive test (`backend/src/interactive.ts`) starts two jails at once on the job's one slot: the solution and the interactor, through `Executor.start`, which returns the process's input and output streams, a promise of its result and a kill function (`exec` is built on it). Each program's stdout is piped into the other's stdin. The interactor's argument is the test's input file as the interactor's own jail sees it (`/box/...`, since each jail mounts the workspace), or `/dev/null` for a folder without tests. When one side ends, the other's input is closed and it is killed a second later if it is still running. Both are built and run with the room's run settings. The solution gets the room's time limit (more for a debug build); the interactor gets two more seconds than the solution, up to `RUN_TIME_LIMIT_MAX_MS`, so the solution's timer goes first; a solution that ran out of wall-clock time while using at most a tenth of it on the CPU was waiting, and the verdict says "missing flush?". Without the sandbox, the CPU time of a killed program is read from `/proc` just before the kill. Each side may write at least 1 MiB, more than the usual output cap, so long conversations fit.

A job can be stopped (Stop, or everyone leaving the room) through an abort signal that reaches every step. A step that is running is killed through the executor's own kill path, the same one the time limit uses: `cgroup.kill` on the step's cgroup plus `SIGKILL` to nsjail, or `SIGKILL` to the process group without the sandbox. A job still waiting for a slot leaves the queue without taking one. The result keeps an existing status (`runtime_error`, or `rejected` before it started) and says `stopped`.

### Compile cache

Running unchanged code again skips the compiler; the output then says `[Compile skipped: code unchanged since the last build]`, and the run record has `compileCached: true`.

- A compile writes into a new directory under `<RUNNER_WORK_DIR>/icpc-build-cache/<server pid>/`. When it succeeds and its inputs are known, the directory is kept as it is and later runs mount it read-only at `/build`; nothing is copied. Failed compiles are never kept.
- A kept build is reused only for the same room, source file, language and exact compiler command, and only while its inputs are unchanged. The command holds the flags of the room's run settings, so changing the C++ standard compiles again, and switching back reuses the earlier build if it is still kept. For C and C++ the inputs are the workspace files GCC lists in its dependency file (`-MMD`), compared by SHA-256, plus the set of C and C++ file names in the workspace, because a new header can shadow an include. Data files such as `2.in` do not count. Files under `/usr` are ignored; any other file outside the workspace, or a dependency file the server cannot parse, means the build is not kept. For Java and Kotlin every `.java` or `.kt` file in the workspace counts.
- Builds live in memory per room: at most 10 per room and 128 MB in all, least recently used first out. A room's builds are deleted when it unloads, and the server removes what an earlier server process left behind when it starts.

### Precompiled header

The image precompiles `bits/stdc++.h` once, while it is built (`node dist/sandbox/buildPch.js /usr/local/lib/icpc-pch` in the Dockerfile), so the first compile of a program that includes it takes about a third of the time.

- GCC uses a precompiled header only if it was built with exactly the flags of the compile, and silently ignores it otherwise. Both therefore take the flags from one place, `cppProfile()` in `languages.ts`. It gives each combination of run settings a profile name (`cpp17-release`, `cpp20-release`, `cpp23-release`), which is also the header's folder: `/usr/local/lib/icpc-pch/cpp17-release/bits/stdc++.h.gch` (about 115 MB), next to a copy of the header itself.
- When the profile's file exists, C++ compiles add `-I /usr/local/lib/icpc-pch/<profile> -Winvalid-pch`; the second flag makes GCC say why when it cannot use the header. The jail sees the folder through its read-only `/usr` mount.
- The image precompiles the default settings only (C++17), to keep it small. A room that chooses another C++ standard, or a debug build, compiles without a precompiled header, so its first compile of `bits/stdc++.h` is slower; the compile cache works as usual. To precompile more, name their profiles on the Dockerfile's line, about 100 MB each: `RUN node dist/sandbox/buildPch.js /usr/local/lib/icpc-pch cpp17-release cpp20-release`.

### Debug builds

A room can switch C and C++ to a debug build (run settings, `buildMode: "debug"`):

- Compiled with `-O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all`, and for C++ also `-D_GLIBCXX_DEBUG`. The first sanitizer error ends the program, so it is a runtime error whose report (with file and line) is on stderr.
- Run with `ASAN_OPTIONS=detect_leaks=0` and `UBSAN_OPTIONS=print_stacktrace=1`. LeakSanitizer is off because it needs `ptrace`, which the seccomp policy denies.
- Sanitizers multiply time and memory, so a debug run gets three times the room's CPU time limit (at most `RUN_TIME_LIMIT_MAX_MS`) and its own memory limit, `RUN_DEBUG_MEMORY_LIMIT_MB` (768 MB by default). That limit is never above the container's memory limit (read from `/sys/fs/cgroup/memory.max`) divided by `RUN_MAX_CONCURRENT`, nor below `RUN_MEMORY_LIMIT_MB`. With the default `mem_limit` of 3 GB in `deploy/compose.yaml` and two runs at once, 768 MB fits.
- The run step keeps `--rlimit_as inf`: AddressSanitizer reserves terabytes of address space it never touches. Real memory is still capped by the cgroup.
- The server offers debug builds only when `g++ -print-file-name=libasan.so` (and `libubsan.so`) finds the runtime libraries; Debian's `build-essential` installs them. A room set to debug on a server without them is asked to choose Release.

### Time limit

A room may choose its CPU time limit per run (run settings, `timeLimitMs`), from 1 second to `RUN_TIME_LIMIT_MAX_MS` (10 s by default); without one it gets `RUN_TIME_LIMIT_MS`. A saved or imported limit above this server's maximum is cut to it when the program runs. The wall-clock limit follows as before (twice the CPU time plus a second), and nsjail's own limits are derived from both. The limit a run had is in its output (`[C++17, release, time limit 3 s]`) and in the `timeLimitMs` of its result and history record.

### PyPy

A room can run Python with PyPy instead of CPython (run settings, `pythonImpl: "pypy"`). The image installs Debian's `pypy3` package; in the jail the program runs as `/usr/bin/pypy3 <file>`, which the jail sees through its `/usr` mount. Without the sandbox, `pypy3` is taken from PATH. PyPy is optional: the server offers it only where it finds it, `/health/runners` lists it under `optional` without counting it towards `ok`, and a room set to PyPy on a server without it is asked to choose CPython.
- `ICPC_PCH_DIR` moves it, for example to a folder built with the same script on a development machine. With the sandbox it must stay under `/usr`, the only host folder the jail mounts.

## What is and is not verified

Verified by unit tests: argument construction, verdict classification, cgroup stat parsing, limit parsing, the run queue, copy-back rules, the runner's behaviour for each verdict (with a fake executor), a test run (one build, one execution per test, giving the slot to a waiting room, with a fake executor; and with real `g++` outside the sandbox), stopping a job while it runs, compiles or waits for a runner (with a fake executor; and a real program with a child process, outside the sandbox), when the compile cache reuses a build (with a fake executor, and with real `g++` outside the sandbox), that a header precompiled by `buildPch.ts` is used by the runner's own compile command (real `g++`, outside the sandbox), live output arriving while a real program runs, and interactive tests with real Python programs outside the sandbox (a guess-the-number pair, a side that ends early, a missing flush, Stop).

Verified against nsjail's source: every command-line flag and configuration field used exists in nsjail 3.6.

Written but not run yet: the `sandbox` job in `.github/workflows/ci.yml`. On GitHub's Ubuntu runners it builds the image, runs the suite below in the container, starts the server, checks that `/health/runners` reports `"sandboxed": true`, and runs one C++ program through HTTP and WebSocket (`.github/scripts/sandbox-smoke.mjs`). Until that job has passed, the list below stands.

**Not verified: anything that needs nsjail actually running.** In particular:

1. nsjail 3.6 builds in the Dockerfile's build stage.
2. The unprivileged server can start nsjail after the entrypoint's cgroup delegation. If not, the fallback is to run the server as root inside the container (weaker, but the jail is the same).
3. The per-step parent cgroup still reports `memory.events`, `memory.peak` and `cpu.stat` after nsjail removes its child cgroup. If not, verdicts degrade to "runtime error", and `isolate` (which writes verdicts to a meta file) is the alternative.
4. `g++`, CPython and the JVM run under the seccomp policy and the mount list, and the JVM fits in 64 processes.
5. The Kafel policy file parses.
6. The image builds the precompiled header, and compiles inside the jail use it.
7. Debug builds run under the jail: AddressSanitizer maps its shadow memory with the address-space limit off and the seccomp policy in place. Older sanitizer runtimes (before GCC 14) can fail at start on hosts whose kernel uses more address-space randomisation (`vm.mmap_rnd_bits` of 32, as on recent Ubuntu); the host fix is `sysctl vm.mmap_rnd_bits=28`.
8. PyPy runs under the jail: its JIT needs executable memory, which nothing here forbids, and it must fit in the run's memory limit.

## Checklist for a new host

On a host where `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` exists (Ubuntu 24.04, for example), AppArmor restricts the unprivileged user namespaces nsjail needs, because it runs as the unprivileged `node` user. Lift the restriction first, as the CI job does:

```sh
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

Then:

```sh
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml run --rm app \
  node --test dist/sandbox/sandbox.integration.test.js
node .github/scripts/sandbox-smoke.mjs http://127.0.0.1:3001 --expect-sandbox
```

The suite runs with `run`, not `exec`. `run` starts a fresh container through the entrypoint (`backend/sandbox/entrypoint.sh`), so the tests run as the unprivileged `node` user inside the delegated cgroup, exactly like the server. `exec` would start them as root, outside that cgroup, which proves nothing about the server's setup.

The last command needs Node 22 on the host. It runs one C++ program through the server's HTTP and WebSocket path, the way the web app does, and requires the CPU time and memory figures that only the sandbox reports.

The suite runs real hostile programs and must pass completely:

| Program | Expected |
| --- | --- |
| Normal C++, Python, Java | Runs; CPU time and memory are reported |
| Fork bomb | Time limit; another room's run still completes; no cgroup left behind |
| Allocate 1 GB | Memory limit |
| Endless output | Output limit, cut at 64 KiB |
| Busy loop; `sleep(100)` | Time limit |
| Fork bomb; `sleep(100)`; each stopped half a second in | Stopped within a second; no cgroup left behind |
| A 5-second stress test with C programs, then with Python | No difference; the iterations per second are printed (a benchmark, not a pass mark) |
| A guess-the-number pair (C++ interactor, Python solution) on two tests; the same without flush; Stop half a second in | Both accepted; the unflushed pair is a time limit that says "missing flush"; stopped within two seconds, no cgroup left |
| Connect to 1.1.1.1 | Fails |
| Read rooms data, server code, `/etc/shadow`, `/proc/1/environ` | Not found; environment shows only the jail's variables |
| Symlink to rooms data left in the workspace | Not copied back |
| Write a 2 GB file | Stops near 16 MiB; not copied back |
| Overwrite `/build/program` or `/usr/bin` | Refused |
| The same program run twice | The second run reuses the build, which is still read-only |
| A C++ compile with `-H` | Lists `! /usr/local/lib/icpc-pch/cpp17-release/bits/stdc++.h.gch`: the precompiled header was used |
| C++20 and C++23 programs in rooms set to those standards | Compile and run |
| Debug build: a heap overflow, a signed overflow | Runtime error, with the sanitizer's report on stderr |
| Debug build: a correct program | Exits 0 |
| Python in a room set to PyPy | Runs with PyPy |
| `unshare(CLONE_NEWUSER)` | Refused; `NoNewPrivs: 1`, `Seccomp: 2`, no capabilities |
| `#include "/dev/zero"` | Compile error |
| 200 KB of input the program never reads | Normal result |

If a test fails, the log nsjail wrote for that step is included in the run's error output (`[Run system error]`).

## Residual risk

The jail shares the host kernel. A kernel vulnerability reachable through the allowed system calls could escape it, and the privileged container offers no second barrier. Time-limit verdicts on shared CPUs are approximate, not contest-grade.
