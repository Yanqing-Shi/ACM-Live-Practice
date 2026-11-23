// What the output channel shows for the room's runs: each result replaces
// it, and a running program's output is appended as it arrives (capability
// "live_output"). No `vscode` import: this is unit-tested with plain Node.
import type { RunOutputMessage, RunResultMessage } from "./protocol";

/**
 * How the output channel changes: its whole text is replaced, or text is
 * added at the end. `reveal` asks for the channel to be shown, once per run,
 * when its program starts printing.
 */
export type ChannelUpdate = ({ replace: string } | { append: string }) & { reveal?: boolean };

/** The output channel's text for the runs it is told about. */
export class RunOutputLog {
  private runId: string | undefined;
  /** The run's latest result text: the progress line while it runs. */
  private header = "";
  /** The output of the run in progress, per stream and in the order it arrived. */
  private streams = { stdout: "", stderr: "" };
  private arrived = "";
  /** The run in progress, which takes live output; false once its result is in. */
  private live = false;
  /** False after something else was written to the channel. */
  private attached = true;
  private revealed = false;

  /** What the channel shows now, as far as this log knows. */
  get text(): string {
    return this.header + (this.live ? this.arrived : "");
  }

  /** Any result replaces the channel; one of a run in progress keeps what it printed. */
  result(message: RunResultMessage): ChannelUpdate {
    const inProgress = message.status === "queued" || message.status === "running";

    if (!inProgress || message.runId === undefined || message.runId !== this.runId) {
      this.startRun(message.runId);
    }

    this.header = message.output;
    this.live = inProgress && message.runId !== undefined;
    this.attached = true;

    return { replace: this.text };
  }

  /** Output of a running program. Null when the channel is not to change. */
  output(message: RunOutputMessage): ChannelUpdate | null {
    // Output of a run whose result is already shown adds nothing to it.
    if (message.runId === this.runId && !this.live) return null;

    // A run this window did not see start (it joined while it ran) clears
    // what the channel showed before.
    const fresh = message.runId !== this.runId;

    if (fresh) {
      this.startRun(message.runId);
      this.header = "";
      this.live = true;
    }

    const reveal = !this.revealed;

    this.revealed = true;

    if (message.reset || fresh) {
      this.streams[message.stream] = message.data;
      this.arrived = message.reset ? this.streams.stdout + this.streams.stderr : message.data;

      return this.attached ? { replace: this.text, reveal } : null;
    }

    this.streams[message.stream] += message.data;
    this.arrived += message.data;

    return this.attached ? { append: message.data, reveal } : null;
  }

  /**
   * Something else is shown in the channel now (a history entry, a test's
   * output): live output stops being added until the next result.
   */
  detach(): void {
    this.attached = false;
  }

  private startRun(runId: string | undefined): void {
    this.runId = runId;
    this.streams = { stdout: "", stderr: "" };
    this.arrived = "";
    this.revealed = false;
  }
}
