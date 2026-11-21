import { useId, useState } from "react";
import {
  DEFAULT_EDITOR_PREFS,
  isValidFontSize,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  TAB_SIZES,
  type EditorPrefs,
} from "../lib/editorPrefs";
import { Modal } from "./Dialogs";

/**
 * This member's editor settings. Every change applies at once, so its effect
 * shows in the editor behind the dialog, and is kept in this browser.
 */
export function EditorSettingsDialog({
  prefs,
  onChange,
  onClose,
}: {
  prefs: EditorPrefs;
  onChange: (prefs: EditorPrefs) => void;
  onClose: () => void;
}) {
  const id = useId();
  // The box keeps what is typed, including half-typed sizes such as "1" on
  // the way to "16"; only a usable size reaches the editor.
  const [fontText, setFontText] = useState(String(prefs.fontSize));
  const fontValid = isValidFontSize(Number(fontText));

  return (
    <Modal title="Editor settings" onClose={onClose}>
      <p className="modal-text">
        These change only your own editor, in this browser. Teammates keep their own.
      </p>

      <div className="settings">
        <label htmlFor={`${id}-font`}>Font size</label>
        <span className="settings-control">
          <input
            id={`${id}-font`}
            type="number"
            inputMode="numeric"
            min={MIN_FONT_SIZE}
            max={MAX_FONT_SIZE}
            value={fontText}
            aria-invalid={fontValid ? undefined : true}
            onChange={(event) => {
              const size = Number(event.target.value);

              setFontText(event.target.value);
              if (isValidFontSize(size)) onChange({ ...prefs, fontSize: size });
            }}
            onBlur={() => setFontText(String(prefs.fontSize))}
          />
          <span className="muted">px</span>
        </span>
        {fontValid ? null : (
          <p className="field-error settings-wide" role="alert">
            Use a whole number from {MIN_FONT_SIZE} to {MAX_FONT_SIZE}.
          </p>
        )}

        <label htmlFor={`${id}-tab`}>Tab size</label>
        <select
          id={`${id}-tab`}
          value={prefs.tabSize}
          onChange={(event) => onChange({ ...prefs, tabSize: Number(event.target.value) })}
        >
          {TAB_SIZES.map((size) => (
            <option key={size} value={size}>
              {size} spaces
            </option>
          ))}
        </select>

        <label className="settings-check settings-wide">
          <input
            type="checkbox"
            checked={prefs.wordWrap}
            onChange={(event) => onChange({ ...prefs, wordWrap: event.target.checked })}
          />
          Wrap long lines
        </label>

        <label className="settings-check settings-wide">
          <input
            type="checkbox"
            checked={prefs.vimKeys}
            onChange={(event) => onChange({ ...prefs, vimKeys: event.target.checked })}
          />
          Vim keys
          <span className="muted">(the mode shows under the editor)</span>
        </label>
      </div>

      <footer className="modal-actions">
        <button
          type="button"
          className="button"
          onClick={() => {
            setFontText(String(DEFAULT_EDITOR_PREFS.fontSize));
            onChange(DEFAULT_EDITOR_PREFS);
          }}
        >
          Reset to defaults
        </button>
        <button type="button" className="button primary" onClick={onClose}>
          Done
        </button>
      </footer>
    </Modal>
  );
}
