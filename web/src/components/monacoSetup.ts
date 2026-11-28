// Shared by every Monaco view, all of which are loaded lazily with Monaco.
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

// Syntax colouring and computing diffs need only the base editor worker.
self.MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

// Monaco's JavaScript and JSON language services would ask that worker for
// hints, completions and errors it cannot answer, and every request would
// end as an error in the console. They are switched off; both keep their
// syntax colouring, which runs without a worker.
monaco.typescript.javascriptDefaults.setModeConfiguration({
  completionItems: false,
  hovers: false,
  documentSymbols: false,
  definitions: false,
  references: false,
  documentHighlights: false,
  rename: false,
  diagnostics: false,
  documentRangeFormattingEdits: false,
  signatureHelp: false,
  onTypeFormattingEdits: false,
  codeActions: false,
  inlayHints: false,
});
monaco.json.jsonDefaults.setModeConfiguration({
  documentFormattingEdits: false,
  documentRangeFormattingEdits: false,
  completionItems: false,
  hovers: false,
  documentSymbols: false,
  tokens: true,
  colors: false,
  foldingRanges: false,
  diagnostics: false,
  selectionRanges: false,
});

const scheme = window.matchMedia("(prefers-color-scheme: dark)");

/** Monaco's theme for the page's colour scheme. Themes are global in Monaco. */
export function currentTheme(): string {
  return scheme.matches ? "vs-dark" : "vs";
}

/** Follow the system's light or dark mode. Returns a function that stops. */
export function followColorScheme(): () => void {
  const onChange = () => monaco.editor.setTheme(currentTheme());

  scheme.addEventListener("change", onChange);
  return () => scheme.removeEventListener("change", onChange);
}
