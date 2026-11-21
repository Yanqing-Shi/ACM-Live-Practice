import * as monaco from "monaco-editor";
import { useEffect, useRef } from "react";
import { currentTheme, followColorScheme } from "./monacoSetup";

type Props = {
  expected: string;
  actual: string;
};

/** Expected against actual output, side by side, read-only. Loaded with Monaco. */
export default function OutputDiff({ expected, actual }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const models = useRef<{ original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel } | null>(
    null
  );

  useEffect(() => {
    if (!hostRef.current) return;

    const original = monaco.editor.createModel("", "plaintext");
    const modified = monaco.editor.createModel("", "plaintext");
    const editor = monaco.editor.createDiffEditor(hostRef.current, {
      theme: currentTheme(),
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      renderSideBySide: true,
      // The panel is narrow; side by side is the point of this view.
      useInlineViewWhenSpaceIsLimited: false,
      enableSplitViewResizing: false,
      renderOverviewRuler: false,
      renderMarginRevertIcon: false,
      renderGutterMenu: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 13,
      lineNumbersMinChars: 3,
    });
    const stopFollowing = followColorScheme();

    editor.setModel({ original, modified });
    models.current = { original, modified };

    return () => {
      stopFollowing();
      editor.dispose();
      original.dispose();
      modified.dispose();
      models.current = null;
    };
  }, []);

  useEffect(() => {
    const current = models.current;

    if (!current) return;
    if (current.original.getValue() !== expected) current.original.setValue(expected);
    if (current.modified.getValue() !== actual) current.modified.setValue(actual);
  }, [expected, actual]);

  return <div ref={hostRef} className="output-diff" data-testid="output-diff" />;
}
