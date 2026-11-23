import { useEffect, useRef, useState } from "react";
import { describeRunConfig } from "../lib/runConfig";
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

  const summary = describeRunConfig(config);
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
            Every run and test run in this room uses these.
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
        </div>
      ) : null}
    </div>
  );
}
