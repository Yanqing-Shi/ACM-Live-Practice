import type { Capability, ClientDescription } from "../protocol";

/** Optional protocol features this web app understands (see `Capability`). */
export const CLIENT_CAPABILITIES: Capability[] = [
  "handoff",
  "lock",
  "idle",
  "roles",
  "presence",
  "runs",
  "restore",
  "review",
  "tests",
  "stop",
  "stress",
  "run_config",
  "live_output",
  "interactive",
];

/** How this app introduces itself in `join_room`. */
export const WEB_CLIENT: ClientDescription = { app: "web", version: __APP_VERSION__ };

/** The feature list from a `session` message. Servers before the handshake send none. */
export function readServerCaps(caps: unknown): string[] {
  return Array.isArray(caps) ? caps.filter((cap): cap is string => typeof cap === "string") : [];
}
