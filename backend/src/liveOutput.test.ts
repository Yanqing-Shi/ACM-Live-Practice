import assert from "assert/strict";
import test from "node:test";
import { LiveOutput } from "./liveOutput";
import type { RunOutputMessage } from "./types";

function liveOutput(maxChars = 1000, intervalMs = 20) {
  const sent: RunOutputMessage[] = [];
  const live = new LiveOutput({ runId: "run_1", send: (message) => sent.push(message), maxChars, intervalMs });

  return { live, sent, data: () => sent.map((message) => [message.stream, message.data]) };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("live output is sent in batches, one message per stretch of one stream", async () => {
  const { live, sent, data } = liveOutput();

  live.push("stdout", "a");
  live.push("stdout", "b");
  live.push("stderr", "!");
  live.push("stdout", "c");
  assert.equal(sent.length, 0, "nothing goes out before the interval");

  await wait(60);

  assert.deepEqual(data(), [
    ["stdout", "ab"],
    ["stderr", "!"],
    ["stdout", "c"],
  ]);
  assert.equal(sent.every((message) => message.runId === "run_1" && message.reset === undefined), true);

  live.push("stdout", "d");
  live.close();
  assert.deepEqual(data().slice(3), [["stdout", "d"]], "closing sends what is waiting");

  live.push("stdout", "late");
  await wait(60);
  assert.equal(sent.length, 4, "nothing is taken after the end");
});

test("each stream keeps at most its limit, and a character is never cut in half", () => {
  const { live, data } = liveOutput(5);

  live.push("stdout", "abc");
  live.push("stdout", "de😀f");
  live.push("stderr", "12345678");
  live.flush();

  assert.deepEqual(data(), [
    ["stdout", "abcde"],
    ["stderr", "12345"],
  ]);

  const emoji = liveOutput(5);

  emoji.live.push("stdout", "abcd😀");
  emoji.live.flush();
  assert.deepEqual(emoji.data(), [["stdout", "abcd"]]);
});

test("a late joiner gets the latest progress and what was sent so far, per stream", () => {
  const { live } = liveOutput();

  assert.deepEqual(live.replay(), [], "nothing to catch up on yet");

  live.progress({
    type: "run_result",
    output: "[Running by Alice...]\n",
    stdout: "",
    stderr: "",
    exitCode: null,
    timedOut: false,
    runner: "Alice",
    status: "running",
    runId: "run_1",
  });
  live.push("stdout", "one\n");
  live.push("stderr", "warn\n");
  live.push("stdout", "two\n");
  live.flush();
  // Still waiting for its batch: the joiner gets it with everyone else.
  live.push("stdout", "three\n");

  assert.deepEqual(
    live.replay().map((message) =>
      message.type === "run_output"
        ? [message.type, message.stream, message.data, message.reset]
        : [message.type, message.status]
    ),
    [
      ["run_result", "running"],
      ["run_output", "stdout", "one\ntwo\n", true],
      ["run_output", "stderr", "warn\n", true],
    ]
  );
  live.close();
});
