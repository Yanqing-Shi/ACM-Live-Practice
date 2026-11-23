// A run's output while it runs. What the program prints is gathered and
// sent at most every 100 ms as `run_output`, so a program that prints line
// by line does not send a message per line. A member who joins while it
// runs is caught up with what was sent so far. The final `run_result` stays
// the authoritative output; this is only a preview of it.
import type { OutputStream } from "./sandbox/executor";
import type { RunOutputMessage, RunResultMessage } from "./types";

/** Live output is sent at most this often per run. */
export const LIVE_OUTPUT_INTERVAL_MS = 100;

const STREAMS: readonly OutputStream[] = ["stdout", "stderr"];

export type LiveOutputOptions = {
  /** The run's id, on every message. */
  runId: string;
  /** Sends a message to every member that receives live output. */
  send: (message: RunOutputMessage) => void;
  /**
   * Characters kept per stream; the rest is dropped. The executor already
   * stops passing output on at the run output limit, so this only guards
   * the copy kept for members who join late.
   */
  maxChars: number;
  intervalMs?: number;
};

export class LiveOutput {
  /** Everything sent so far, per stream: what a late joiner is sent. */
  private readonly sent: Record<OutputStream, string> = { stdout: "", stderr: "" };
  /** Waiting for the next batch, in the order it was printed. */
  private pending: Array<{ stream: OutputStream; data: string }> = [];
  private readonly pendingChars: Record<OutputStream, number> = { stdout: 0, stderr: 0 };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private latestProgress: RunResultMessage | null = null;

  constructor(private readonly options: LiveOutputOptions) {}

  get runId(): string {
    return this.options.runId;
  }

  /** Remember the run's latest "queued" or "running" result, for late joiners. */
  progress(message: RunResultMessage): void {
    this.latestProgress = message;
  }

  /** The program printed `text`; it goes out with the next batch. */
  push(stream: OutputStream, text: string): void {
    if (this.closed || !text) return;

    const room = this.options.maxChars - this.sent[stream].length - this.pendingChars[stream];

    if (room <= 0) return;

    let data = text;

    if (data.length > room) {
      // Never end on half of a surrogate pair.
      data = data.slice(0, /[\uD800-\uDBFF]/.test(data[room - 1]) ? room - 1 : room);
    }

    if (!data) return;

    const last = this.pending[this.pending.length - 1];

    if (last?.stream === stream) {
      last.data += data;
    } else {
      this.pending.push({ stream, data });
    }

    this.pendingChars[stream] += data.length;

    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.options.intervalMs ?? LIVE_OUTPUT_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  /** Send what is waiting now, one message per stretch of one stream. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;

    const batch = this.pending;

    this.pending = [];
    this.pendingChars.stdout = 0;
    this.pendingChars.stderr = 0;

    for (const { stream, data } of batch) {
      this.sent[stream] += data;
      this.options.send({ type: "run_output", runId: this.runId, stream, data });
    }
  }

  /**
   * What a member who joins now is sent: the run's latest progress result,
   * then the output so far, one message per stream that printed anything.
   * Output still waiting for its batch reaches them with that batch.
   */
  replay(): Array<RunResultMessage | RunOutputMessage> {
    const messages: Array<RunResultMessage | RunOutputMessage> = [];

    if (this.latestProgress) messages.push(this.latestProgress);

    for (const stream of STREAMS) {
      if (this.sent[stream]) {
        messages.push({ type: "run_output", runId: this.runId, stream, data: this.sent[stream], reset: true });
      }
    }

    return messages;
  }

  /** The run has ended: send what is still waiting, then take nothing more. */
  close(): void {
    if (this.closed) return;

    this.flush();
    this.closed = true;
  }
}
