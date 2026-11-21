type StorageLike = Pick<Storage, "getItem" | "setItem">;

const STORAGE_KEY = "icpc.clockNotify";

/**
 * Whether this member asked for desktop notifications of clock alerts. It
 * is kept in this browser; unusable storage just means "no".
 */
export function createClockNotifyPref(storage: StorageLike | null) {
  return {
    get(): boolean {
      try {
        return storage?.getItem(STORAGE_KEY) === "on";
      } catch {
        return false;
      }
    },
    set(on: boolean): void {
      try {
        storage?.setItem(STORAGE_KEY, on ? "on" : "off");
      } catch {
        // Not remembered, which only means asking again next time.
      }
    },
  };
}

/** Why this page cannot show desktop notifications at all, or null if it can. */
export function notificationsUnavailable(): string | null {
  if (typeof Notification === "undefined") {
    return "This browser cannot show desktop notifications.";
  }

  if (!window.isSecureContext) {
    return "Desktop notifications need the app to be opened over https.";
  }

  return null;
}
