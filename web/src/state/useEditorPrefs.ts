import { useCallback, useState } from "react";
import { browserLocalStorage, createEditorPrefsStore, type EditorPrefs } from "../lib/editorPrefs";

const store = createEditorPrefsStore(browserLocalStorage());

/** This member's editor settings, saved in this browser whenever they change. */
export function useEditorPrefs(): [EditorPrefs, (next: EditorPrefs) => void] {
  const [prefs, setPrefs] = useState(() => store.load());
  const update = useCallback((next: EditorPrefs) => setPrefs(store.save(next)), []);

  return [prefs, update];
}
