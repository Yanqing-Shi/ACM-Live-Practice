import type { Capability, ClientDescription } from "./protocol";

/**
 * Optional features this server supports, announced in `session.caps` and
 * `GET /health` ("idle" only while the automatic hand-over is turned on).
 */
export const SERVER_CAPABILITIES: readonly Capability[] = [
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

const KNOWN = new Set<string>(SERVER_CAPABILITIES);

/** The features this server offers as configured: without the hand-over, no "idle". */
export function offeredCapabilities(idleHandoverMs: number): Capability[] {
  return SERVER_CAPABILITIES.filter((cap) => cap !== "idle" || idleHandoverMs > 0);
}

/**
 * The features a connection announced that this server also knows. Names
 * from newer clients that this server does not know are dropped.
 */
export function readCapabilities(announced: readonly string[] | undefined): Set<Capability> {
  const caps = new Set<Capability>();

  for (const name of announced || []) {
    if (KNOWN.has(name)) caps.add(name as Capability);
  }

  return caps;
}

/** "web 1.0.0", or a note that the client predates the handshake. */
export function describeClient(client: ClientDescription | undefined): string {
  return client ? `${client.app} ${client.version}` : "client without handshake";
}
