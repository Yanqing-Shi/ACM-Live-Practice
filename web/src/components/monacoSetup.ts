// Shared by every Monaco view, all of which are loaded lazily with Monaco.
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

// Syntax colouring and computing diffs need only the base editor worker.
self.MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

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
