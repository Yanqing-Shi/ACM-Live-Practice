// What both executors do with the process they start: collect its output
// up to the cap, and kill it when the wall-clock timer runs out, when it
// writes too much, when the request is stopped, or when the caller asks.
// Each executor brings its own way to kill (a process group, or a cgroup)
// and its own way to decide the verdict afterwards. Feeding the input is up
// to whoever started the process: all of it at once (`execStarted`), or as
// a conversation with another program.
import type { ChildProcess } from "child_process";
import { PassThrough } from "stream";
import { StringDecoder } from "string_decoder";
import type { ExecResult, OutputListener, OutputStream, StartedProcess } from "./executor";

export type SuperviseOptions = {
  /**
   * Kill the step and everything it started, at once. May be called more
   * than once; it must not throw.
   */
  kill: () => void;
  /** Real time the step may take before it is killed. */
  timeoutMs: number;
  /** Bytes kept per output stream; the step is killed when one exceeds it. */
  outputBytes: number;
  /** Kills the step when it fires. */
  signal?: AbortSignal;
  /** When the step was started; defaults to now. */
  startedAt?: number;
  /** Receives the kept output as it arrives; see `ExecRequest.onOutput`. */
  onOutput?: OutputListener;
};

export type SupervisedExit = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  wallTimeMs: number;
  /** The step was killed because the wall-clock timer ran out. */
  timedOut: boolean;
  /** A stream passed the output cap: what was kept is cut off there. */
  outputTruncated: boolean;
  /** The step was killed because the request's signal fired. */
  stopped: boolean;
  /** Why the process could not be started at all. */
  spawnError?: Error;
};

/**
 * Why a step was killed; only the first reason counts. "kill" is the
 * caller's own reason, such as the other side of a conversation having
 * ended: the exit then simply says how the process died.
 */
type KillReason = "time" | "output" | "stop" | "kill";

export type Supervision = {
  /** Resolves once the process has exited and its output streams are closed. */
  exit: Promise<SupervisedExit>;
  /** Kill the process now; see `StartedProcess.kill`. */
  kill: () => void;
};

/**
 * Watch a process that was just spawned until it has exited and its output
 * streams are closed. Call it right after `spawn`, before yielding, so no
 * output or error event is missed. The process's input is left open.
 */
export function supervise(child: ChildProcess, options: SuperviseOptions): Supervision {
  const startedAt = options.startedAt ?? Date.now();
  const { signal } = options;
  let killFromOutside: () => void = () => {};

  const exit = new Promise<SupervisedExit>((resolve) => {
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    // A UTF-8 character can be split between two reads; each decoder holds
    // the first bytes back until the rest arrives.
    const decoders = options.onOutput
      ? { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") }
      : null;
    let finished = false;
    let killedFor: KillReason | null = null;
    let outputTruncated = false;

    const killFor = (reason: KillReason): void => {
      if (finished) return;

      // A step killed for running too long is not also "stopped" when the
      // Stop button is pressed while it is being killed, and the other way
      // round.
      killedFor ??= reason;
      options.kill();
    };

    const onAbort = (): void => killFor("stop");

    killFromOutside = () => killFor("kill");
    const timer = setTimeout(() => killFor("time"), options.timeoutMs);

    const forward = (stream: OutputStream, text: string): void => {
      if (!text) return;

      try {
        options.onOutput?.(stream, text);
      } catch {
        // Whoever listens must not be able to break the step.
      }
    };

    const keep = (stream: OutputStream, chunk: Buffer): void => {
      chunks[stream].push(chunk);
      sizes[stream] += chunk.length;

      if (decoders) forward(stream, decoders[stream].write(chunk));
    };

    const collect = (stream: OutputStream, chunk: Buffer): void => {
      const room = options.outputBytes - sizes[stream];

      if (room <= 0) return;

      if (chunk.length > room) {
        keep(stream, chunk.subarray(0, room));
        outputTruncated = true;
        killFor("output");
        return;
      }

      keep(stream, chunk);
    };

    const finish = (exitCode: number | null, exitSignal: string | null, spawnError?: Error): void => {
      if (finished) return;

      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);

      if (decoders) {
        // Bytes of an unfinished character at the very end.
        forward("stdout", decoders.stdout.end());
        forward("stderr", decoders.stderr.end());
      }

      resolve({
        stdout: Buffer.concat(chunks.stdout).toString("utf8"),
        stderr: Buffer.concat(chunks.stderr).toString("utf8"),
        exitCode,
        signal: exitSignal,
        wallTimeMs: Date.now() - startedAt,
        timedOut: killedFor === "time",
        outputTruncated,
        stopped: killedFor === "stop",
        spawnError,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk));
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, exitSignal) => finish(code, exitSignal));

    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    // A program that exits without reading its input closes the pipe while
    // we are still writing. Without this handler that EPIPE is an unhandled
    // 'error' event and takes the whole server down.
    child.stdin?.on("error", () => {});
  });

  return { exit, kill: () => killFromOutside() };
}

/** `exec` on top of `start`: the whole input at once, then end of input. */
export function execStarted(started: StartedProcess, stdin: string | undefined): Promise<ExecResult> {
  if (stdin) started.stdin.write(stdin);

  started.stdin.end();
  return started.result;
}

/** A started step that has already ended, or never began, with this result. */
export function finishedProcess(result: ExecResult): StartedProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();

  // Whatever is written goes nowhere, and there is no output.
  stdin.on("error", () => {});
  stdin.resume();
  stdout.end();

  return { stdin, stdout, result: Promise.resolve(result), kill: () => {} };
}

/**
 * The result of a step that was stopped before it started: no process was
 * created. Executors return it when the request's signal has already fired.
 */
export function stoppedBeforeStart(): ExecResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: null,
    signal: null,
    verdict: "runtime_error",
    wallTimeMs: 0,
    outputTruncated: false,
    stopped: true,
  };
}
