import assert from "node:assert/strict";
import test from "node:test";
import {
  clockAlertDecision,
  clockAlertThresholds,
  crossedThresholds,
  describeClockAlert,
  type ClockAlertMemory,
} from "../contestClock";
import type { ContestState } from "../protocol";

const START = Date.parse("2026-11-01T10:00:00.000Z");
const MINUTE = 60_000;
const DEFAULT_THRESHOLDS = clockAlertThresholds(undefined);

function contest(overrides: Partial<ContestState> = {}): ContestState {
  return { durationMinutes: 300, startedAt: null, endedAt: null, ...overrides };
}

function running(durationMinutes = 300): ContestState {
  return contest({ durationMinutes, startedAt: "2026-11-01T10:00:00.000Z" });
}

/** Run the check at each time (minutes after the start); collect the alerts. */
function watch(steps: Array<{ at: number; contest: ContestState | null }>, thresholds = DEFAULT_THRESHOLDS) {
  let memory: ClockAlertMemory = null;
  const alerts: number[] = [];

  for (const step of steps) {
    const decision = clockAlertDecision(step.contest, START + step.at * MINUTE, thresholds, memory);

    memory = decision.memory;
    if (decision.alert !== null) alerts.push(decision.alert);
  }

  return alerts;
}

test("the setting lists minutes; time up is added, and an empty list turns alerts off", () => {
  assert.deepEqual(clockAlertThresholds(undefined), [60, 15, 5, 1, 0]);
  assert.deepEqual(clockAlertThresholds("often"), [60, 15, 5, 1, 0]);
  assert.deepEqual(clockAlertThresholds([30, 10]), [30, 10, 0]);
  assert.deepEqual(clockAlertThresholds([10, -5, 0, "3", Number.NaN, 2.5]), [10, 2.5, 0]);
  assert.deepEqual(clockAlertThresholds([]), []);
});

test("a threshold counts when the time left passes it", () => {
  assert.equal(crossedThresholds(15 * MINUTE + 1, 15 * MINUTE, [60, 15, 5]), 15);
  assert.equal(crossedThresholds(15 * MINUTE, 15 * MINUTE - 1000, [60, 15, 5]), null);
  assert.equal(crossedThresholds(20 * MINUTE, 16 * MINUTE, [60, 15, 5]), null);
  assert.equal(crossedThresholds(1000, 0, [5, 0]), 0);
  assert.equal(crossedThresholds(16 * MINUTE, 14 * MINUTE, []), null);
});

test("several thresholds passed in one tick report only the smallest", () => {
  assert.equal(crossedThresholds(70 * MINUTE, 3 * MINUTE, [60, 15, 5, 1, 0]), 5);
  assert.deepEqual(watch([{ at: 230, contest: running() }, { at: 297, contest: running() }]), [5]);
});

test("each alert comes once, down to time up", () => {
  const steps = [];

  for (let at = 235; at <= 302; at += 0.5) steps.push({ at, contest: running() });

  assert.deepEqual(watch(steps), [60, 15, 5, 1, 0]);
  assert.deepEqual(watch(steps, clockAlertThresholds([10])), [10, 0]);
  assert.deepEqual(watch(steps, clockAlertThresholds([])), []);
});

test("joining late does not announce what already passed", () => {
  assert.deepEqual(watch([{ at: 290, contest: running() }, { at: 290.5, contest: running() }]), []);
  assert.deepEqual(watch([{ at: 290, contest: running() }, { at: 295.5, contest: running() }]), [5]);
});

test("a changed length starts afresh instead of replaying alerts", () => {
  assert.deepEqual(
    watch([
      { at: 280, contest: running(300) },
      { at: 280.5, contest: running(283) },
      { at: 281, contest: running(283) },
    ]),
    []
  );
  assert.deepEqual(
    watch([
      { at: 284, contest: running(300) },
      { at: 286, contest: running(300) },
      { at: 286.5, contest: running(320) },
      { at: 305.5, contest: running(320) },
    ]),
    [15, 15]
  );
});

test("a reset re-arms the alerts; leaving the room forgets the contest", () => {
  const again = contest({ startedAt: "2026-11-01T15:30:00.000Z" });

  assert.deepEqual(
    watch([
      { at: 299, contest: running() },
      { at: 300.5, contest: running() },
      { at: 301, contest: contest() },
      { at: 330, contest: again },
      { at: 330 + 300.5, contest: again },
    ]),
    [0, 0]
  );
  assert.deepEqual(
    watch([
      { at: 284, contest: running() },
      { at: 284.5, contest: null },
      { at: 286, contest: running() },
    ]),
    []
  );
});

test("a contest ended by hand has nothing to announce", () => {
  const ended = contest({
    startedAt: "2026-11-01T10:00:00.000Z",
    endedAt: "2026-11-01T14:50:00.000Z",
  });

  assert.deepEqual(watch([{ at: 280, contest: running() }, { at: 296, contest: ended }]), []);
});

test("alerts are worded for people", () => {
  assert.equal(describeClockAlert(60), "1 hour left in the contest.");
  assert.equal(describeClockAlert(15), "15 minutes left in the contest.");
  assert.equal(describeClockAlert(1), "1 minute left in the contest.");
  assert.equal(describeClockAlert(0), "Time is up. The contest is over.");
});
