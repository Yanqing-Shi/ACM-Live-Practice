import { useId, useState } from "react";
import { findStressProgram, runnableFiles, STRESS_HINT } from "../lib/stressTests";
import type { StressStartMessage } from "../protocol";
import { Modal } from "./Dialogs";

/** The longest budget offered here; the server may cap it lower. */
const MAX_BUDGET_SECONDS = 600;

/**
 * Settings for a stress test of the open solution: generator and brute force
 * (`gen.*` and `brute.*` next to it, when they exist), time budget and an
 * optional first seed.
 */
export function StressDialog({
  files,
  solutionPath,
  onStart,
  onCancel,
}: {
  files: ReadonlyArray<{ path: string }>;
  solutionPath: string;
  onStart: (message: StressStartMessage) => void;
  onCancel: () => void;
}) {
  const choices = runnableFiles(files, solutionPath);
  const [generator, setGenerator] = useState(findStressProgram(files, solutionPath, "gen") ?? "");
  const [brute, setBrute] = useState(findStressProgram(files, solutionPath, "brute") ?? "");
  const [seconds, setSeconds] = useState("10");
  const [seed, setSeed] = useState("");
  const ids = { generator: useId(), brute: useId(), budget: useId(), seed: useId() };
  const budget = Number(seconds);
  const seedValue = seed.trim() === "" ? undefined : Number(seed);
  const problem = !generator
    ? "Choose the generator."
    : !brute
      ? "Choose the brute force."
      : generator === brute
        ? "The generator and the brute force must be different files."
        : !Number.isFinite(budget) || budget <= 0 || budget > MAX_BUDGET_SECONDS
          ? `The time budget is a number of seconds, up to ${MAX_BUDGET_SECONDS}.`
          : seedValue !== undefined && !Number.isSafeInteger(seedValue)
            ? "The seed is a whole number, or empty for a random one."
            : null;

  const options = (current: string) => (
    <>
      {current === "" ? <option value="">Choose a file…</option> : null}
      {choices.map((path) => (
        <option key={path} value={path}>
          {path}
        </option>
      ))}
    </>
  );

  return (
    <Modal title="Stress test" onClose={onCancel}>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();

          if (problem) return;

          onStart({
            type: "stress_start",
            solutionPath,
            generatorPath: generator,
            brutePath: brute,
            budgetMs: Math.round(budget * 1000),
            ...(seedValue !== undefined ? { seed: seedValue } : {}),
          });
        }}
      >
        <p className="modal-text">
          Runs the generator with seed after seed and gives what it prints to the brute force and to{" "}
          <code>{solutionPath}</code>, until their outputs differ. The failing case is saved next to
          the solution as stress.in, stress.ans and stress.out.
        </p>
        {choices.length < 2 ? <p className="field-hint">{STRESS_HINT}</p> : null}

        <label htmlFor={ids.generator}>Generator</label>
        <select id={ids.generator} value={generator} onChange={(event) => setGenerator(event.target.value)}>
          {options(generator)}
        </select>
        <span className="field-hint">Prints one random input; its first argument is the seed.</span>

        <label htmlFor={ids.brute}>Brute force</label>
        <select id={ids.brute} value={brute} onChange={(event) => setBrute(event.target.value)}>
          {options(brute)}
        </select>
        <span className="field-hint">A simple, slow solution you trust.</span>

        <div className="stress-numbers">
          <div className="form">
            <label htmlFor={ids.budget}>Time budget (seconds)</label>
            <input
              id={ids.budget}
              type="number"
              min={1}
              max={MAX_BUDGET_SECONDS}
              step="any"
              value={seconds}
              onChange={(event) => setSeconds(event.target.value)}
            />
          </div>
          <div className="form">
            <label htmlFor={ids.seed}>First seed</label>
            <input
              id={ids.seed}
              type="number"
              step={1}
              placeholder="random"
              value={seed}
              onChange={(event) => setSeed(event.target.value)}
            />
          </div>
        </div>
        <span className="field-hint">The server stops at its own maximum, 30 seconds unless it was set otherwise.</span>

        {problem ? <p className="field-error">{problem}</p> : null}

        <footer className="modal-actions">
          <button type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={problem !== null}>
            Start
          </button>
        </footer>
      </form>
    </Modal>
  );
}
