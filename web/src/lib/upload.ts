import { resolveNewEntry } from "./workspaceTree";

/**
 * The most one room file can hold: the server's default per-file limit
 * (ICPC_MAX_FILE_SIZE, 256 KiB), counted in characters as the server counts
 * them. A server configured lower still refuses with its own message.
 */
export const MAX_UPLOAD_CHARS = 256 * 1024;

const TOO_LARGE = "is larger than 256 KiB, the most one room file can hold";

/** True when a file of this many bytes cannot fit, so it is not even read. */
export function uploadTooLarge(sizeBytes: number): boolean {
  // UTF-8 needs at most 3 bytes for each character the server counts.
  return sizeBytes > 3 * MAX_UPLOAD_CHARS;
}

/** The text of a file, or why it is not a text file the room can hold. */
export function decodeTextFile(
  bytes: Uint8Array
): { ok: true; text: string } | { ok: false; error: string } {
  // Source code and test data never contain a NUL byte; binaries nearly always do.
  if (bytes.includes(0)) return { ok: false, error: "is not a text file" };

  let text: string;

  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: "is not UTF-8 text" };
  }

  if (text.length > MAX_UPLOAD_CHARS) return { ok: false, error: TOO_LARGE };

  return { ok: true, text };
}

export type UploadCandidate = { name: string; text: string } | { name: string; error: string };

/** Read one chosen or dropped file. */
export async function readUploadCandidate(file: {
  name: string;
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}): Promise<UploadCandidate> {
  if (uploadTooLarge(file.size)) return { name: file.name, error: TOO_LARGE };

  try {
    const decoded = decodeTextFile(new Uint8Array(await file.arrayBuffer()));

    return decoded.ok
      ? { name: file.name, text: decoded.text }
      : { name: file.name, error: decoded.error };
  } catch {
    // A dropped folder arrives as an entry that cannot be read.
    return { name: file.name, error: "could not be read (folders cannot be uploaded)" };
  }
}

export type UploadPlan = {
  /** New files, in the order chosen. */
  create: Array<{ path: string; content: string }>;
  /** Names already taken in the target folder. They are never overwritten. */
  skipped: string[];
  /** Files that cannot become room files, each with the reason. */
  refused: Array<{ name: string; error: string }>;
};

/** Which of the chosen files become new files in `parent`, and which do not. */
export function planUpload(
  candidates: UploadCandidate[],
  parent: string,
  existing: ReadonlySet<string>
): UploadPlan {
  const taken = new Set(existing);
  const plan: UploadPlan = { create: [], skipped: [], refused: [] };

  for (const candidate of candidates) {
    if (taken.has(parent ? `${parent}/${candidate.name}` : candidate.name)) {
      plan.skipped.push(candidate.name);
      continue;
    }

    if ("error" in candidate) {
      plan.refused.push(candidate);
      continue;
    }

    const resolved = resolveNewEntry(candidate.name, parent, taken);

    if (!resolved.ok) {
      plan.refused.push({
        name: candidate.name,
        error: `has a name that cannot be used (${resolved.error})`,
      });
      continue;
    }

    taken.add(resolved.path);
    plan.create.push({ path: resolved.path, content: candidate.text });
  }

  return plan;
}

/** "a", "a and b", "a, b and c", "a, b, c and 4 more". */
function listNames(names: string[], max = 3): string {
  const shown = names.length > max + 1 ? names.slice(0, max) : names;
  const rest = names.length - shown.length;
  const items = rest > 0 ? [...shown, `${rest} more`] : shown;

  return items.length === 1
    ? items[0]
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * What to tell the uploader. Files that went through need no message: they
 * appear in the tree. Skipped and refused files are reported.
 */
export function describeUpload(
  plan: UploadPlan,
  parent: string
): Array<{ kind: "info" | "error"; text: string }> {
  const notices: Array<{ kind: "info" | "error"; text: string }> = [];

  if (plan.skipped.length > 0) {
    const where = parent ? `in ${parent}` : "at the top level";

    notices.push({
      kind: "info",
      text: `Skipped ${listNames(plan.skipped)}: ${
        plan.skipped.length === 1 ? "that name is" : "those names are"
      } already taken ${where}. Nothing was overwritten.`,
    });
  }

  if (plan.refused.length > 0) {
    const shown = plan.refused.length > 4 ? plan.refused.slice(0, 3) : plan.refused;
    const more = plan.refused.length - shown.length;

    notices.push({
      kind: "error",
      text: `Not uploaded: ${shown.map((file) => `${file.name} ${file.error}`).join("; ")}${
        more > 0 ? `; and ${more} more` : ""
      }.`,
    });
  }

  return notices;
}
