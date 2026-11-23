import type { Capability, ClientDescription } from "./protocol";

/** Optional features this server supports, announced in `session.caps`. */
export const SERVER_CAPABILITIES: readonly Capability[] = ["tests", "stop", "stress", "live_output", "interactive"];

const KNOWN = new Set<string>(SERVER_CAPABILITIES);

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
