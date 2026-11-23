import type { RoomReview, RunDetails } from "../protocol";
import { readServerCaps } from "./capabilities";

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };

    if (typeof body.message === "string") return body.message;
  } catch {
    // Not JSON; fall through to the status text.
  }

  return `Request failed (${response.status})`;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/**
 * The optional features this server offers, from `GET /health`, known before
 * joining. Empty for servers that do not say, or when it cannot be read.
 */
export async function fetchServerCaps(): Promise<string[]> {
  try {
    const response = await fetch("/health");

    return response.ok ? readServerCaps(((await response.json()) as { caps?: unknown }).caps) : [];
  } catch {
    return [];
  }
}

export async function createRoom(): Promise<string> {
  const response = await fetch("/rooms", { method: "POST" });

  if (!response.ok) throw new Error(await readError(response));

  const body = (await response.json()) as { roomId?: unknown };

  if (typeof body.roomId !== "string") {
    throw new Error("The server did not return a team code");
  }

  return body.roomId;
}

/** Hand the browser a file to save, as a download. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");

  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadWorkspaceZip(roomId: string, token: string): Promise<void> {
  const response = await fetch(`/rooms/${encodeURIComponent(roomId)}/workspace.zip`, {
    headers: authHeaders(token),
  });

  if (!response.ok) throw new Error(await readError(response));

  saveBlob(await response.blob(), `icpc-${roomId}-workspace.zip`);
}

/** One run with its output, input and source, which room updates leave out. */
export async function fetchRunDetails(
  roomId: string,
  token: string,
  runId: string
): Promise<RunDetails> {
  const response = await fetch(
    `/rooms/${encodeURIComponent(roomId)}/runs/${encodeURIComponent(runId)}`,
    { headers: authHeaders(token) }
  );

  if (!response.ok) throw new Error(await readError(response));

  const record = (await response.json()) as Partial<RunDetails> | null;

  if (!record || typeof record.id !== "string" || typeof record.output !== "string") {
    throw new Error("The server sent a run that could not be read");
  }

  return record as RunDetails;
}

/** Who had the keyboard and the runs over time (the server must list "review"). */
export async function fetchReview(roomId: string, token: string): Promise<RoomReview> {
  const response = await fetch(`/rooms/${encodeURIComponent(roomId)}/review`, {
    headers: authHeaders(token),
  });

  if (!response.ok) throw new Error(await readError(response));

  const review = (await response.json()) as Partial<RoomReview> | null;

  if (!review || !Array.isArray(review.members) || !Array.isArray(review.runs)) {
    throw new Error("The server sent a review that could not be read");
  }

  return review as RoomReview;
}

export async function downloadSnapshot(roomId: string, token: string): Promise<void> {
  const response = await fetch(`/rooms/${encodeURIComponent(roomId)}/snapshot`, {
    headers: authHeaders(token),
  });

  if (!response.ok) throw new Error(await readError(response));

  const snapshot: unknown = await response.json();

  saveBlob(
    new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }),
    `icpc-${roomId}-snapshot.json`
  );
}

export async function importSnapshot(
  roomId: string,
  token: string,
  file: File
): Promise<void> {
  let snapshot: unknown;

  try {
    snapshot = JSON.parse(await file.text());
  } catch {
    throw new Error("That file is not a valid snapshot (not JSON)");
  }

  const response = await fetch(`/rooms/${encodeURIComponent(roomId)}/snapshot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(snapshot),
  });

  if (!response.ok) throw new Error(await readError(response));
}
