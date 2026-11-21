// Draws the controller's cursor and members' pointers in the editors that
// show those files. What to draw comes from `PresenceModel`; this file only
// turns it into VS Code decorations.
import * as vscode from "vscode";
import {
  nextPointerChange,
  pointerPhase,
  presenceColor,
  PRESENCE_COLORS,
  type PresenceSnapshot,
  type RemoteCursor,
} from "./presence";

/** `#rrggbb` with an alpha channel. */
function withAlpha(color: string, alpha: number): string {
  const channel = Math.round(alpha * 255)
    .toString(16)
    .padStart(2, "0");

  return `${color}${channel}`;
}

/** The decoration types for one member colour. */
type ColorStyles = {
  selection: vscode.TextEditorDecorationType;
  caret: vscode.TextEditorDecorationType;
  pointer: vscode.TextEditorDecorationType;
  pointerFading: vscode.TextEditorDecorationType;
  label: vscode.TextEditorDecorationType;
  labelFading: vscode.TextEditorDecorationType;
};

function createStyles(color: string): ColorStyles {
  const create = (options: vscode.DecorationRenderOptions) =>
    vscode.window.createTextEditorDecorationType(options);
  const pointerLine = (alpha: number) =>
    create({
      isWholeLine: true,
      backgroundColor: withAlpha(color, alpha),
      overviewRulerColor: withAlpha(color, alpha * 3),
      overviewRulerLane: vscode.OverviewRulerLane.Full,
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
  const label = (alpha: number) =>
    create({
      after: {
        margin: "0 0 0 1.5em",
        backgroundColor: withAlpha(color, alpha),
        color: withAlpha("#ffffff", alpha),
        fontWeight: "600",
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });

  return {
    selection: create({
      backgroundColor: withAlpha(color, 0.3),
      borderRadius: "2px",
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
    // A zero-width character with a border on both sides draws a thin caret
    // without moving the text around it.
    caret: create({
      before: {
        contentText: "\u200b",
        border: "1px solid",
        borderColor: color,
        margin: "0 -1px",
      },
      overviewRulerColor: color,
      overviewRulerLane: vscode.OverviewRulerLane.Full,
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    }),
    pointer: pointerLine(0.22),
    pointerFading: pointerLine(0.08),
    label: label(1),
    labelFading: label(0.35),
  };
}

function nameHover(text: string): vscode.MarkdownString {
  return new vscode.MarkdownString().appendText(text);
}

export class PresenceDecorations implements vscode.Disposable {
  private readonly styles = new Map<number, ColorStyles>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly snapshot: (now: number) => PresenceSnapshot,
    /** The room path an editor's document stands for, or null. */
    private readonly pathOf: (uri: vscode.Uri) => string | null
  ) {}

  /** Redraw every visible editor. Cheap enough to call on any change. */
  render(): void {
    const now = Date.now();
    const presence = this.snapshot(now);

    for (const editor of vscode.window.visibleTextEditors) {
      this.renderEditor(editor, presence, now);
    }

    clearTimeout(this.timer);
    this.timer = undefined;

    // Pointers fade and disappear on their own, so draw again then.
    const delay = nextPointerChange(presence.pointers, now);

    if (delay !== null) {
      this.timer = setTimeout(() => this.render(), delay + 20);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);

    for (const styles of this.styles.values()) {
      for (const type of Object.values(styles)) type.dispose();
    }

    this.styles.clear();
  }

  private stylesFor(userName: string): ColorStyles {
    const index = presenceColor(userName);
    let styles = this.styles.get(index);

    if (!styles) {
      styles = createStyles(PRESENCE_COLORS[index]);
      this.styles.set(index, styles);
    }

    return styles;
  }

  private renderEditor(editor: vscode.TextEditor, presence: PresenceSnapshot, now: number): void {
    const path = this.pathOf(editor.document.uri);
    const decorations = new Map<vscode.TextEditorDecorationType, vscode.DecorationOptions[]>();
    const add = (type: vscode.TextEditorDecorationType, option: vscode.DecorationOptions) => {
      decorations.set(type, [...(decorations.get(type) || []), option]);
    };

    if (path !== null && presence.cursor?.path === path) {
      this.addCursor(editor.document, presence.cursor, add);
    }

    for (const pointer of presence.pointers) {
      if (pointer.path !== path) continue;

      const styles = this.stylesFor(pointer.userName);
      const fading = pointerPhase(pointer, now) === "fading";
      const document = editor.document;
      const lastLine = document.lineCount - 1;
      const startLine = Math.min(pointer.startLine, lastLine);
      const endLine = Math.min(Math.max(pointer.endLine, startLine), lastLine);
      const labelAt = document.lineAt(startLine).range.end;

      add(fading ? styles.pointerFading : styles.pointer, {
        range: new vscode.Range(startLine, 0, endLine, 0),
        hoverMessage: nameHover(`${pointer.userName} is pointing here`),
      });
      add(fading ? styles.labelFading : styles.label, {
        range: new vscode.Range(labelAt, labelAt),
        renderOptions: { after: { contentText: ` ${pointer.userName} ` } },
      });
    }

    // Every type in use anywhere is set, so what is no longer there is cleared.
    for (const styles of this.styles.values()) {
      for (const type of Object.values(styles)) {
        editor.setDecorations(type, decorations.get(type) || []);
      }
    }
  }

  private addCursor(
    document: vscode.TextDocument,
    cursor: RemoteCursor,
    add: (type: vscode.TextEditorDecorationType, option: vscode.DecorationOptions) => void
  ): void {
    const styles = this.stylesFor(cursor.userName);
    const hoverMessage = nameHover(cursor.userName);

    for (const selection of cursor.selections) {
      const anchor = document.validatePosition(
        new vscode.Position(selection.anchor.line, selection.anchor.ch)
      );
      const head = document.validatePosition(
        new vscode.Position(selection.head.line, selection.head.ch)
      );
      const range = new vscode.Range(anchor, head);

      if (!range.isEmpty) add(styles.selection, { range, hoverMessage });

      // The caret is drawn where its range starts. Covering the next
      // character too lets hovering it show the name.
      const lineEnd = document.lineAt(head.line).range.end;
      const caretRange = head.isBefore(lineEnd)
        ? new vscode.Range(head, head.translate(0, 1))
        : new vscode.Range(head, head);

      add(styles.caret, { range: caretRange, hoverMessage: range.isEmpty ? hoverMessage : undefined });
    }
  }
}
