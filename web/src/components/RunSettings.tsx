import { useEffect, useId, useRef, useState } from "react";
import {
  describeRunConfig,
  effectiveTimeLimitMs,
  formatSeconds,
  parseTimeLimitSeconds,
} from "../lib/runConfig";
import type { ClientMessage, RunConfig, RunOptions } from "../protocol";
import { ChevronDown } from "./icons";

/** One setting, as a row of segmented buttons. */
function Choice<T extends string>({
  label,
  value,
  choices,
  disabled,
  onChoose,
}: {
  label: string;
  value: T;
  choices: ReadonlyArray<readonly [T, string]>;
  disabled: boolean;
  onChoose: (value: T) => void;
}) {
  return (
    <div className="run-setting">
      <span className="run-setting-label">{label}</span>
      <div className="segmented" role="radiogroup" aria-label={label}>
        {choices.map(([choice, text]) => (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={value === choice}
            className={value === choice ? "segment selected" : "segment"}
            disabled={disabled}
            onClick={() => {
              if (choice !== value) onChoose(choice);
            }}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The time limit in seconds. A change is sent when the box loses focus or
 * Enter is pressed, and left alone while this person is typing in it.
 */
function TimeLimitEditor({
  valueMs,
  range,
  disabled,
  onChange,
}: {
  valueMs: number;
  range: NonNullable<RunOptions["timeLimit"]>;
  disabled: boolean;
  onChange: (ms: number) => void;
}) {
  const [text, setText] = useState(formatSeconds(valueMs));
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();

  // Another change (from this box, or the room) arrived.
  useEffect(() => {
    if (document.activeElement === input.current) return;

    setText(formatSeconds(valueMs));
    setError(null);
  }, [valueMs]);

  function commit() {
    const parsed = parseTimeLimitSeconds(text, range);

    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }

    setError(null);
    setText(formatSeconds(parsed.ms));

    if (parsed.ms !== valueMs) onChange(parsed.ms);
  }

  return (
    <>
      <div className="run-setting">
        <label className="run-setting-label" htmlFor={id}>
          Time limit
        </label>
        <span className="time-limit-field">
          <input
            ref={input}
            id={id}
            type="number"
            inputMode="decimal"
            step={0.5}
            min={range.minMs / 1000}
            max={range.maxMs / 1000}
            value={text}
            disabled={disabled}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
          s
        </span>
      </div>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="field-hint">
          CPU time per run, from {formatSeconds(range.minMs)} to {formatSeconds(range.maxMs)} s
          (server default {formatSeconds(range.defaultMs)} s). Debug builds get three times as
          much.
        </p>
      )}
    </>
  );
}

/**
 * The room's run settings, beside Run: a button that shows them and opens
 * their controls. Everyone sees them; only the member with control can
 * change them, which the server checks as well.
 */
export function RunSettings({
  config,
  options,
  canChange,
  send,
}: {
  config: RunConfig;
  options: RunOptions;
  canChange: boolean;
  send: (message: ClientMessage) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const summary = describeRunConfig(config, options);
  const timeLimitMs = effectiveTimeLimitMs(config, options);
  const change = (changes: Partial<RunConfig>) => send({ type: "update_run_config", config: changes });

  return (
    <div className="run-settings" ref={ref}>
      <button
        type="button"
        className="button small run-settings-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Run settings: ${summary}`}
        title="How the room's code is compiled and run"
        onClick={() => setOpen(!open)}
      >
        <span data-testid="run-settings-summary">{summary}</span>
        <ChevronDown />
      </button>

      {open ? (
        <div className="run-settings-popover" role="dialog" aria-label="Run settings">
          <h2>Run settings</h2>
          <p className="muted">
            Every run, test run and stress test in this room uses these.
            {canChange ? "" : " Only the member with control can change them."}
          </p>

          {options.cppStandards.length > 0 ? (
            <Choice
              label="C++ standard"
              value={config.cppStandard}
              choices={options.cppStandards.map((standard) => [standard, `C++${standard}`] as const)}
              disabled={!canChange}
              onChoose={(cppStandard) => change({ cppStandard })}
            />
          ) : null}

          {/* Shown without the sanitizers only to let a room that came with debug go back. */}
          {options.debugBuild || config.buildMode === "debug" ? (
            <Choice
              label="C and C++ build"
              value={config.buildMode}
              choices={
                options.debugBuild
                  ? [
                      ["release", "Release"],
                      ["debug", "Debug"],
                    ]
                  : [["release", "Release"]]
              }
              disabled={!canChange}
              onChoose={(buildMode) => change({ buildMode })}
            />
          ) : null}
          {config.buildMode === "debug" ? (
            <p className="field-hint">
              Debug builds stop at an out-of-bounds access, a signed overflow or a bad
              iterator and show where. They run slower, so they get three times the time and
              more memory.
            </p>
          ) : null}

          {/* As with the build: without PyPy, shown only to let a room go back. */}
          {options.pypy || config.pythonImpl === "pypy" ? (
            <Choice
              label="Python"
              value={config.pythonImpl}
              choices={
                options.pypy
                  ? [
                      ["cpython", "CPython"],
                      ["pypy", "PyPy"],
                    ]
                  : [["cpython", "CPython"]]
              }
              disabled={!canChange}
              onChoose={(pythonImpl) => change({ pythonImpl })}
            />
          ) : null}

          {options.timeLimit && timeLimitMs !== null ? (
            <TimeLimitEditor
              valueMs={timeLimitMs}
              range={options.timeLimit}
              disabled={!canChange}
              onChange={(ms) => change({ timeLimitMs: ms })}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
