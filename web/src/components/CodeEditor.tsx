import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import { useEffect, useRef } from "react";
import type { EditorPrefs } from "../lib/editorPrefs";
import { minimalEdit } from "../lib/textDiff";

// Only syntax colouring is used, which needs just the base editor worker.
self.MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

function prefersDark(): boolean {
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Tab size belongs to each model (file), not to the editor. */
function indentOptions(tabSize: number): monaco.editor.ITextModelUpdateOptions {
  return { tabSize, indentSize: tabSize };
}

type Props = {
  /** Workspace path of the file shown; the editor keeps one model per path. */
  path: string;
  content: string;
  /**
   * Changes whenever `content` was replaced by the server (another member's
   * edit, an import, a file written by a run) rather than typed here. The
   * model is only rewritten then, never in response to local typing.
   */
  remoteRev: number;
  language: string;
  readOnly: boolean;
  /** This member's own settings; they never affect anyone else's editor. */
  prefs: EditorPrefs;
  onChange: (path: string, content: string) => void;
  onRun: () => void;
  /** Vim keys could not be loaded; the editor carries on without them. */
  onVimError: (message: string) => void;
};

export default function CodeEditor({
  path,
  content,
  remoteRev,
  language,
  readOnly,
  prefs,
  onChange,
  onRun,
  onVimError,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const vimStatusRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const vimRef = useRef<{ dispose: () => void } | null>(null);
  const models = useRef(new Map<string, monaco.editor.ITextModel>());
  const viewStates = useRef(new Map<string, monaco.editor.ICodeEditorViewState | null>());
  const shownPath = useRef("");
  const applyingRemote = useRef(false);
  // The server revision each model was last brought up to date with.
  const appliedRevs = useRef(new Map<string, number>());
  const { fontSize, tabSize, wordWrap, vimKeys } = prefs;
  const latest = useRef({ onChange, onRun, onVimError, readOnly, tabSize });

  latest.current = { onChange, onRun, onVimError, readOnly, tabSize };

  useEffect(() => {
    if (!hostRef.current) return;

    const editor = monaco.editor.create(hostRef.current, {
      model: null,
      theme: prefersDark() ? "vs-dark" : "vs",
      automaticLayout: true,
      minimap: { enabled: false },
      // The member's tab size applies as chosen, instead of being guessed
      // from each file's existing indentation.
      detectIndentation: false,
      scrollBeyondLastLine: false,
      renderWhitespace: "selection",
      fixedOverflowWidgets: true,
      readOnly: true,
    });

    editorRef.current = editor;

    const changeListener = editor.onDidChangeModelContent(() => {
      if (applyingRemote.current || latest.current.readOnly) return;

      const model = editor.getModel();
      if (!model) return;

      latest.current.onChange(shownPath.current, model.getValue());
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      latest.current.onRun();
    });

    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const onSchemeChange = () => monaco.editor.setTheme(scheme.matches ? "vs-dark" : "vs");

    scheme.addEventListener("change", onSchemeChange);

    const modelMap = models.current;

    return () => {
      scheme.removeEventListener("change", onSchemeChange);
      changeListener.dispose();
      // Vim keys detach through the editor, so they go while it still exists.
      vimRef.current?.dispose();
      vimRef.current = null;
      editor.dispose();

      for (const model of modelMap.values()) model.dispose();

      modelMap.clear();
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    let model = models.current.get(path);

    if (!model) {
      model = monaco.editor.createModel(content, language);
      model.updateOptions(indentOptions(latest.current.tabSize));
      models.current.set(path, model);
      appliedRevs.current.set(path, remoteRev);
    } else if (model.getLanguageId() !== language) {
      monaco.editor.setModelLanguage(model, language);
    }

    if (shownPath.current !== path || editor.getModel() !== model) {
      if (shownPath.current) {
        viewStates.current.set(shownPath.current, editor.saveViewState());
      }

      shownPath.current = path;
      editor.setModel(model);

      const viewState = viewStates.current.get(path);
      if (viewState) editor.restoreViewState(viewState);
    }

    // Text typed here reaches `content` a moment later, so `content` can be
    // behind the model while typing. Writing it back would delete keystrokes.
    // Only a new server revision is allowed to change the model.
    if (appliedRevs.current.get(path) === remoteRev) return;

    appliedRevs.current.set(path, remoteRev);

    const edit = minimalEdit(model.getValue(), content);

    if (!edit) return;

    // The smallest possible change, so an observer's view does not jump.
    const start = model.getPositionAt(edit.start);
    const end = model.getPositionAt(edit.end);

    applyingRemote.current = true;

    try {
      model.applyEdits([
        {
          range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
          text: edit.text,
          forceMoveMarkers: true,
        },
      ]);
    } finally {
      applyingRemote.current = false;
    }
  }, [path, content, remoteRev, language]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);

  useEffect(() => {
    editorRef.current?.updateOptions({ fontSize, wordWrap: wordWrap ? "on" : "off" });
  }, [fontSize, wordWrap]);

  useEffect(() => {
    for (const model of models.current.values()) model.updateOptions(indentOptions(tabSize));
  }, [tabSize]);

  useEffect(() => {
    const editor = editorRef.current;
    const statusBar = vimStatusRef.current;

    if (!vimKeys || !editor || !statusBar) return;

    let cancelled = false;

    // Loaded only by members who switch Vim keys on.
    import("monaco-vim")
      .then(({ initVimMode }) => {
        if (cancelled) return;

        const vim = initVimMode(editor, statusBar);

        // monaco-vim builds Monaco's shift command without the service that
        // tab-stop rounding needs in this Monaco version, so >> and << threw
        // on lines indented by a non-multiple of the tab size. Without tab
        // stops they add or remove one indentation step, which is what Vim's
        // own >> does.
        editor.updateOptions({ useTabStops: false });
        vimRef.current = {
          dispose: () => {
            vim.dispose();
            editor.updateOptions({ useTabStops: true });
          },
        };
      })
      .catch((error: unknown) => {
        if (cancelled) return;

        latest.current.onVimError(
          `Vim keys could not be loaded: ${error instanceof Error ? error.message : String(error)}`
        );
      });

    return () => {
      cancelled = true;
      vimRef.current?.dispose();
      vimRef.current = null;
    };
    // Attached again when the font size changes: Vim sizes its block cursor
    // from the font when it attaches.
  }, [vimKeys, fontSize]);

  return (
    <div className="code-editor">
      <div ref={hostRef} className="editor-host" data-testid="code-editor" />
      {/* Vim's mode and its : and / command line. */}
      {vimKeys ? <div ref={vimStatusRef} className="vim-status" data-testid="vim-status" /> : null}
    </div>
  );
}
