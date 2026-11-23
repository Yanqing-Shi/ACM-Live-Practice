import { useMemo, useSyncExternalStore } from "react";
import { fetchRunDetails } from "../lib/api";
import { RunDetailsCache } from "../lib/runs";

/**
 * Full run records for the room, fetched on demand and kept while the room
 * is open. The component re-renders whenever a fetch starts or finishes.
 */
export function useRunDetails(roomId: string, sessionToken: string): RunDetailsCache {
  const cache = useMemo(
    () => new RunDetailsCache((runId) => fetchRunDetails(roomId, sessionToken, runId)),
    [roomId, sessionToken]
  );

  useSyncExternalStore(cache.subscribe, () => cache.version);
  return cache;
}
