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

Code lives in `backend/src/sandbox/`: `executor.ts` (interface), `directExecutor.ts` (no isolation, for development), `nsjailExecutor.ts`, `supervise.ts` (what both executors do with the process: input, output cap, timer, stop), `languages.ts`, `build.ts` (the compile step), `buildCache.ts`, `limits.ts`, `runQueue.ts`.

A press of Run or Run tests is one job (`backend/src/runJob.ts`): one copy of the room's files in one workspace directory, and one slot of the run queue. A test run builds once and starts a separate jail for each test, all on that workspace, so a file one test writes is still there for the next; files are copied back to the room once, at the end. Between tests the job gives its slot to a room that is waiting and queues again behind it.

A stress test (`backend/src/stressTest.ts`) is one job too: it builds the generator, the brute force and the solution once, then starts three jails per iteration (generator, brute force, solution), all on one workspace, giving its slot to a waiting room between iterations. The generator gets 2 seconds and an output cap of the room's file size limit, the brute force 10 seconds, the solution the run limits. Without the sandbox this machine managed about 90 to 115 iterations a second with C programs and 11 to 15 with Python; the benchmark in the integration suite reports the rate inside the sandbox.

While a program of an ordinary run runs, the executor passes on what it prints as it arrives (`ExecRequest.onOutput`, decoded so that a character split between two reads arrives whole, and only up to the output cap). The server sends it in batches, at most every 100 ms, as `run_output` to clients with capability `live_output` (`backend/src/liveOutput.ts`); the final `run_result` is still the whole output. A program's stdout to a pipe is block-buffered, as it is on a judge, so what it does not flush (`flush=True`, `endl`, `fflush`) appears only when it exits. There is no pseudo-terminal, by choice: a program must behave here as it will on the judge.

An interactive test (`backend/src/interactive.ts`) starts two jails at once on the job's one slot: the solution and the interactor, through `Executor.start`, which returns the process's input and output streams, a promise of its result and a kill function (`exec` is built on it). Each program's stdout is piped into the other's stdin. The interactor's argument is the test's input file as the interactor's own jail sees it (`/box/...`, since each jail mounts the workspace), or `/dev/null` for a folder without tests. When one side ends, the other's input is closed and it is killed a second later if it is still running. The interactor gets two more seconds of time limit than the solution, so the solution's timer goes first; a solution that ran out of wall-clock time while using at most a tenth of it on the CPU was waiting, and the verdict says "missing flush?". Without the sandbox, the CPU time of a killed program is read from `/proc` just before the kill. Each side may write at least 1 MiB, more than the usual output cap, so long conversations fit.

A job can be stopped (Stop, or everyone leaving the room) through an abort signal that reaches every step. A step that is running is killed through the executor's own kill path, the same one the time limit uses: `cgroup.kill` on the step's cgroup plus `SIGKILL` to nsjail, or `SIGKILL` to the process group without the sandbox. A job still waiting for a slot leaves the queue without taking one. The result keeps an existing status (`runtime_error`, or `rejected` before it started) and says `stopped`.

### Compile cache

Running unchanged code again skips the compiler; the output then says `[Compile skipped: code unchanged since the last build]`, and the run record has `compileCached: true`.

- A compile writes into a new directory under `<RUNNER_WORK_DIR>/icpc-build-cache/<server pid>/`. When it succeeds and its inputs are known, the directory is kept as it is and later runs mount it read-only at `/build`; nothing is copied. Failed compiles are never kept.
- A kept build is reused only for the same room, source file, language and exact compiler command, and only while its inputs are unchanged. For C and C++ the inputs are the workspace files GCC lists in its dependency file (`-MMD`), compared by SHA-256, plus the set of C and C++ file names in the workspace, because a new header can shadow an include. Data files such as `2.in` do not count. Files under `/usr` are ignored; any other file outside the workspace, or a dependency file the server cannot parse, means the build is not kept. For Java and Kotlin every `.java` or `.kt` file in the workspace counts.
- Builds live in memory per room: at most 10 per room and 128 MB in all, least recently used first out. A room's builds are deleted when it unloads, and the server removes what an earlier server process left behind when it starts.

### Precompiled header

The image precompiles `bits/stdc++.h` once, while it is built (`node dist/sandbox/buildPch.js /usr/local/lib/icpc-pch` in the Dockerfile), so the first compile of a program that includes it takes about a third of the time.

- GCC uses a precompiled header only if it was built with exactly the flags of the compile, and silently ignores it otherwise. Both therefore take the flags from one list, `CPP_PROFILE` in `languages.ts`, whose name (`cpp17-release`) is also the header's folder: `/usr/local/lib/icpc-pch/cpp17-release/bits/stdc++.h.gch` (about 115 MB), next to a copy of the header itself.
- When that file exists, C++ compiles add `-I /usr/local/lib/icpc-pch/cpp17-release -Winvalid-pch`; the second flag makes GCC say why when it cannot use the header. The jail sees the folder through its read-only `/usr` mount.
- `ICPC_PCH_DIR` moves it, for example to a folder built with the same script on a development machine. With the sandbox it must stay under `/usr`, the only host folder the jail mounts.

## What is and is not verified

Verified by unit tests: argument construction, verdict classification, cgroup stat parsing, limit parsing, the run queue, copy-back rules, the runner's behaviour for each verdict (with a fake executor), a test run (one build, one execution per test, giving the slot to a waiting room, with a fake executor; and with real `g++` outside the sandbox), stopping a job while it runs, compiles or waits for a runner (with a fake executor; and a real program with a child process, outside the sandbox), when the compile cache reuses a build (with a fake executor, and with real `g++` outside the sandbox), that a header precompiled by `buildPch.ts` is used by the runner's own compile command (real `g++`, outside the sandbox), live output arriving while a real program runs, and interactive tests with real Python programs outside the sandbox (a guess-the-number pair, a side that ends early, a missing flush, Stop).

Verified against nsjail's source: every command-line flag and configuration field used exists in nsjail 3.6.

**Not verified: anything that needs nsjail actually running.** In particular:

1. nsjail 3.6 builds in the Dockerfile's build stage.
2. The unprivileged server can start nsjail after the entrypoint's cgroup delegation. If not, the fallback is to run the server as root inside the container (weaker, but the jail is the same).
3. The per-step parent cgroup still reports `memory.events`, `memory.peak` and `cpu.stat` after nsjail removes its child cgroup. If not, verdicts degrade to "runtime error", and `isolate` (which writes verdicts to a meta file) is the alternative.
4. `g++`, CPython and the JVM run under the seccomp policy and the mount list, and the JVM fits in 64 processes.
5. The Kafel policy file parses.
6. The image builds the precompiled header, and compiles inside the jail use it.

## Checklist for a new host

```sh
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml exec app \
  node --test dist/sandbox/sandbox.integration.test.js
```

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
| `unshare(CLONE_NEWUSER)` | Refused; `NoNewPrivs: 1`, `Seccomp: 2`, no capabilities |
| `#include "/dev/zero"` | Compile error |
| 200 KB of input the program never reads | Normal result |

If a test fails, the log nsjail wrote for that step is included in the run's error output (`[Run system error]`).

## Residual risk

The jail shares the host kernel. A kernel vulnerability reachable through the allowed system calls could escape it, and the privileged container offers no second barrier. Time-limit verdicts on shared CPUs are approximate, not contest-grade.
