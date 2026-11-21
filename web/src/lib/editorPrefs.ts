/**
 * Each member's own editor settings. They are kept in this browser only and
 * never sent to the room: a teammate's font size changes nobody else's view.
 */

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export type EditorPrefs = {
  /** In pixels. */
  fontSize: number;
  /** Width of a tab and of one indentation step, in spaces. */
  tabSize: number;
  wordWrap: boolean;
  vimKeys: boolean;
};

export const DEFAULT_EDITOR_PREFS: EditorPrefs = {
  fontSize: 14,
  tabSize: 4,
  wordWrap: false,
  vimKeys: false,
};

export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 32;
export const TAB_SIZES: readonly number[] = [2, 4, 8];

const STORAGE_KEY = "icpc.editorPrefs";

function safely<T>(action: () => T, fallback: T): T {
  // Storage can be unavailable (private mode, blocked site data).
  try {
    return action();
  } catch {
    return fallback;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidFontSize(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_FONT_SIZE &&
    value <= MAX_FONT_SIZE
  );
}

/**
 * Settings from whatever was stored. Each field that is missing or unusable
 * falls back to its own default, so one bad value (a hand edit, a value from
 * another version) does not reset the others.
 */
export function sanitizeEditorPrefs(value: unknown): EditorPrefs {
  const raw = isRecord(value) ? value : {};
  const defaults = DEFAULT_EDITOR_PREFS;

  return {
    fontSize: isValidFontSize(raw.fontSize) ? raw.fontSize : defaults.fontSize,
    tabSize:
      typeof raw.tabSize === "number" && TAB_SIZES.includes(raw.tabSize)
        ? raw.tabSize
        : defaults.tabSize,
    wordWrap: typeof raw.wordWrap === "boolean" ? raw.wordWrap : defaults.wordWrap,
    vimKeys: typeof raw.vimKeys === "boolean" ? raw.vimKeys : defaults.vimKeys,
  };
}

/** Where the browser keeps the settings. `storage` is null where it cannot be reached. */
export function createEditorPrefsStore(storage: StorageLike | null) {
  return {
    load(): EditorPrefs {
      return safely(() => {
        const stored = storage?.getItem(STORAGE_KEY);

        return sanitizeEditorPrefs(stored ? JSON.parse(stored) : null);
      }, { ...DEFAULT_EDITOR_PREFS });
    },
    /** Keeps the settings if storage allows, and returns them as they apply. */
    save(prefs: EditorPrefs): EditorPrefs {
      const clean = sanitizeEditorPrefs(prefs);

      safely(() => storage?.setItem(STORAGE_KEY, JSON.stringify(clean)), undefined);
      return clean;
    },
  };
}

/** `window.localStorage`, or null where even looking it up throws. */
export function browserLocalStorage(): StorageLike | null {
  return safely(() => window.localStorage, null);
}
