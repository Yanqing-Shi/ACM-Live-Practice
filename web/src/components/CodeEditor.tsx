import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import { useEffect, useRef } from "react";
import type { EditorPrefs } from "../lib/editorPrefs";
import {
  escapeMarkdown,
  linesOfRange,
  presenceColor,
  PRESENCE_COLORS,
  selectionsFromMonaco,
  toMonacoPosition,
} from "../lib/presence";
import { minimalEdit } from "../lib/textDiff";
import type { CursorSelection } from "../protocol";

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

/** A scroll within this long after the person's own input counts as theirs. */
const USER_INPUT_WINDOW_MS = 500;

export type EditorPointer = {
  id: number;
  userName: string;
  startLine: number;
  endLine: number;
  fading: boolean;
};

export type RevealRequest = {
  path: string;
  startLine: number;
  endLine: number;
  /** Changes for every request, so the same lines can be shown twice. */
  seq: number;
};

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
  /** The controller's cursor in this file, drawn for everyone else. */
  remoteCursor?: { userName: string; selections: CursorSelection[] } | null;
  /** Lines members are pointing at in this file. */
  pointers?: readonly EditorPointer[];
  /** Keep `remoteCursor` in view: an observer following the controller. */
  follow?: boolean;
  /** The person scrolled this editor themselves. */
  onUserScroll?: () => void;
  /** Lines to bring into view once, when this file is shown. */
  reveal?: RevealRequest | null;
  /** This person's cursor moved while they can edit. */
  onCursorChange?: (path: string, selections: CursorSelection[]) => void;
  /** Point at lines for everyone. Leave out where the server cannot relay it. */
  onPoint?: (path: string, startLine: number, endLine: number) => void;
  /** Whether a click on a line number points at that line. */
  pointOnLineNumberClick?: boolean;
};

const NEVER_GROWS = monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges;

function colorClass(userName: string): string {
  return `presence-c${presenceColor(userName)}`;
}

/** A thin caret and selection highlight in the member's colour, named on hover. */
function cursorDecorations(
  model: monaco.editor.ITextModel,
  cursor: { userName: string; selections: CursorSelection[] }
): monaco.editor.IModelDeltaDecoration[] {
  const color = colorClass(cursor.userName);
  const hoverMessage = { value: escapeMarkdown(cursor.userName) };
  const decorations: monaco.editor.IModelDeltaDecoration[] = [];

  cursor.selections.forEach((selection, index) => {
    const anchor = model.validatePosition(toMonacoPosition(selection.anchor));
    const head = model.validatePosition(toMonacoPosition(selection.head));
    const range = monaco.Range.fromPositions(anchor, head);

    if (!range.isEmpty()) {
      decorations.push({
        range,
        options: { className: `remote-selection ${color}`, hoverMessage, stickiness: NEVER_GROWS },
      });
    }

    decorations.push({
      range: monaco.Range.fromPositions(head),
      options: {
        beforeContentClassName: `remote-caret ${color}`,
        stickiness: NEVER_GROWS,
        overviewRuler:
          index === 0
            ? {
                color: PRESENCE_COLORS[presenceColor(cursor.userName)],
                position: monaco.editor.OverviewRulerLane.Full,
              }
            : null,
      },
    });

    // The caret itself has no width, so the name is shown when hovering the
    // character next to it.
    const lineEnd = model.getLineMaxColumn(head.lineNumber);
    const nextTo =
      head.column < lineEnd
        ? new monaco.Range(head.lineNumber, head.column, head.lineNumber, head.column + 1)
        : head.column > 1
          ? new monaco.Range(head.lineNumber, head.column - 1, head.lineNumber, head.column)
          : null;

    if (nextTo && range.isEmpty()) {
      decorations.push({ range: nextTo, options: { hoverMessage, stickiness: NEVER_GROWS } });
    }
  });

  return decorations;
}

/** Highlighted whole lines with the pointer's name after the first one. */
function pointerDecorations(
  model: monaco.editor.ITextModel,
  pointers: readonly EditorPointer[]
): monaco.editor.IModelDeltaDecoration[] {
  const decorations: monaco.editor.IModelDeltaDecoration[] = [];
  const lastLine = model.getLineCount();

  for (const pointer of pointers) {
    const color = colorClass(pointer.userName);
    const fading = pointer.fading ? " remote-fading" : "";
    const startLine = Math.min(pointer.startLine + 1, lastLine);
    const endLine = Math.min(Math.max(pointer.endLine + 1, startLine), lastLine);
    const labelColumn = model.getLineMaxColumn(startLine);

    decorations.push(
      {
        range: new monaco.Range(startLine, 1, endLine, 1),
        options: {
          isWholeLine: true,
          className: `remote-pointer ${color}${fading}`,
          linesDecorationsClassName: `remote-pointer-margin ${color}${fading}`,
          hoverMessage: { value: `${escapeMarkdown(pointer.userName)} is pointing here` },
          overviewRuler: {
            color: PRESENCE_COLORS[presenceColor(pointer.userName)],
            position: monaco.editor.OverviewRulerLane.Full,
          },
        },
      },
      {
        range: new monaco.Range(startLine, labelColumn, startLine, labelColumn),
        options: {
          showIfCollapsed: true,
          after: {
            content: pointer.userName,
            inlineClassName: `remote-pointer-label ${color}${fading}`,
            cursorStops: monaco.editor.InjectedTextCursorStops.None,
          },
        },
      }
    );
  }

  return decorations;
}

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
  remoteCursor = null,
  pointers,
  follow = false,
  onUserScroll,
  reveal = null,
  onCursorChange,
  onPoint,
  pointOnLineNumberClick = false,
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
  const cursorLayer = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const pointerLayer = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  // Scrolling done here (following, showing lines) is not the person's own.
  const scrollingByCode = useRef(false);
  const appliedReveal = useRef(0);
  const { fontSize, tabSize, wordWrap, vimKeys } = prefs;
  const latest = useRef({
    onChange,
    onRun,
    onVimError,
    readOnly,
    tabSize,
    onUserScroll,
    onCursorChange,
    onPoint,
    pointOnLineNumberClick,
  });

  latest.current = {
    onChange,
    onRun,
    onVimError,
    readOnly,
    tabSize,
    onUserScroll,
    onCursorChange,
    onPoint,
    pointOnLineNumberClick,
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const editor = monaco.editor.create(host, {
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
    cursorLayer.current = editor.createDecorationsCollection();
    pointerLayer.current = editor.createDecorationsCollection();

    const changeListener = editor.onDidChangeModelContent(() => {
      if (applyingRemote.current || latest.current.readOnly) return;

      const model = editor.getModel();
      if (!model) return;

      latest.current.onChange(shownPath.current, model.getValue());
    });

    const selectionListener = editor.onDidChangeCursorSelection(() => {
      const { onCursorChange: report, readOnly: locked } = latest.current;
      const selections = editor.getSelections();

      if (report && !locked && selections && editor.getModel()) {
        report(shownPath.current, selectionsFromMonaco(selections));
      }
    });

    // A click on a line number selects that line (dragging selects several);
    // once the button is released, the selected lines are pointed at.
    const onLineNumbers = (event: monaco.editor.IEditorMouseEvent) =>
      event.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS;
    let pressedOnLineNumbers = false;
    const mouseDownListener = editor.onMouseDown((event) => {
      pressedOnLineNumbers = onLineNumbers(event) && event.event.leftButton;
    });
    const mouseUpListener = editor.onMouseUp((event) => {
      const { onPoint: point, pointOnLineNumberClick: enabled } = latest.current;
      const selection = editor.getSelection();
      const pressed = pressedOnLineNumbers;

      pressedOnLineNumbers = false;

      if (!point || !enabled || !selection || !pressed || !onLineNumbers(event)) return;

      const clicked = event.target.position?.lineNumber ?? selection.startLineNumber;
      const lines =
        clicked >= selection.startLineNumber && clicked <= selection.endLineNumber
          ? linesOfRange(selection)
          : { startLine: clicked - 1, endLine: clicked - 1 };

      point(shownPath.current, lines.startLine, lines.endLine);
    });

    // Scrolling right after a wheel turn, a key press or while a mouse
    // button is held is the person's own; anything else (following, an
    // edit from the controller, a resize) is not.
    let lastInputAt = 0;
    let pointerDown = false;
    const markInput = () => {
      lastInputAt = Date.now();
    };
    const onPointerDown = () => {
      pointerDown = true;
      markInput();
    };
    const onPointerUp = () => {
      pointerDown = false;
    };

    host.addEventListener("wheel", markInput, { capture: true, passive: true });
    host.addEventListener("keydown", markInput, true);
    host.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);

    const scrollListener = editor.onDidScrollChange((event) => {
      if (!event.scrollTopChanged || scrollingByCode.current || applyingRemote.current) return;

      if (pointerDown || Date.now() - lastInputAt < USER_INPUT_WINDOW_MS) {
        latest.current.onUserScroll?.();
      }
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
      host.removeEventListener("wheel", markInput, { capture: true });
      host.removeEventListener("keydown", markInput, true);
      host.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      changeListener.dispose();
      selectionListener.dispose();
      mouseDownListener.dispose();
      mouseUpListener.dispose();
      scrollListener.dispose();
      // Vim keys detach through the editor, so they go while it still exists.
      vimRef.current?.dispose();
      vimRef.current = null;
      editor.dispose();

      for (const model of modelMap.values()) model.dispose();

      modelMap.clear();
      editorRef.current = null;
      cursorLayer.current = null;
      pointerLayer.current = null;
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
      scrollingByCode.current = true;

      try {
        editor.setModel(model);

        const viewState = viewStates.current.get(path);
        if (viewState) editor.restoreViewState(viewState);
      } finally {
        scrollingByCode.current = false;
      }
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
    const editor = editorRef.current;

    editor?.updateOptions({ readOnly });

    // Whoever can edit now shares where their cursor already is.
    const selections = editor?.getSelections();

    if (editor?.getModel() && !readOnly && selections) {
      latest.current.onCursorChange?.(shownPath.current, selectionsFromMonaco(selections));
    }
  }, [readOnly, path]);

  // Decorations belong to the model shown, and are cleared when it changes,
  // so these run after the model effect above. Between cursor updates,
  // Monaco moves them along with the text as edits arrive.
  useEffect(() => {
    const model = editorRef.current?.getModel();

    cursorLayer.current?.set(model && remoteCursor ? cursorDecorations(model, remoteCursor) : []);
  }, [path, remoteCursor]);

  useEffect(() => {
    const model = editorRef.current?.getModel();

    pointerLayer.current?.set(model && pointers ? pointerDecorations(model, pointers) : []);
  }, [path, pointers]);

  // While following, the view moves only when the controller's caret leaves it.
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    const head = remoteCursor?.selections[0]?.head;

    if (!editor || !model || !follow || !head) return;

    scrollingByCode.current = true;

    try {
      editor.revealPositionInCenterIfOutsideViewport(
        model.validatePosition(toMonacoPosition(head)),
        monaco.editor.ScrollType.Immediate
      );
    } finally {
      scrollingByCode.current = false;
    }
  }, [path, remoteCursor, follow]);

  useEffect(() => {
    const editor = editorRef.current;

    if (!editor || !reveal || reveal.path !== path || appliedReveal.current === reveal.seq) return;

    appliedReveal.current = reveal.seq;
    scrollingByCode.current = true;

    try {
      editor.revealLinesInCenterIfOutsideViewport(
        reveal.startLine + 1,
        reveal.endLine + 1,
        monaco.editor.ScrollType.Immediate
      );
    } finally {
      scrollingByCode.current = false;
    }
  }, [path, reveal]);

  // "Point Here for Everyone" in the editor's context menu, for the selected
  // lines or the line that was right-clicked.
  const canPoint = Boolean(onPoint);

  useEffect(() => {
    const editor = editorRef.current;

    if (!editor || !canPoint) return;

    const action = editor.addAction({
      id: "icpc-live.point",
      label: "Point Here for Everyone",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 0,
      run: (target) => {
        const selection = target.getSelection();

        if (!selection) return;

        const lines = linesOfRange(selection);

        latest.current.onPoint?.(shownPath.current, lines.startLine, lines.endLine);
      },
    });

    return () => action.dispose();
  }, [canPoint]);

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
