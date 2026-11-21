// What a server offers, found out before joining it. No `vscode` import, so
// it can be unit tested.

export type GetLike = (
  input: string,
  init: { signal?: AbortSignal }
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

/** `GET /health` on the server, over http(s) even when it was given as ws(s). */
function healthEndpoint(serverUrl: string): string {
  const url = new URL("/health", serverUrl);

  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  return url.toString();
}

/**
 * The optional features a server lists in `GET /health`, for example whether
 * it has coach seats. Empty for a server that lists none, or that cannot be
 * asked: then nothing optional is offered.
 */
export async function fetchServerCapabilities(
  serverUrl: string,
  fetchImpl: GetLike = globalThis.fetch,
  timeoutMs = 5000
): Promise<string[]> {
  try {
    const response = await fetchImpl(healthEndpoint(serverUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) return [];

    const body = await response.json();
    const caps = body && typeof body === "object" ? (body as { caps?: unknown }).caps : undefined;

    return Array.isArray(caps) ? caps.filter((cap): cap is string => typeof cap === "string") : [];
  } catch {
    return [];
  }
}
