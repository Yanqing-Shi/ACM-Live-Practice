import fs from "fs";
import path from "path";

/** Resolved on every call so tests and deployments can point it elsewhere. */
export function getRoomsDataDir(): string {
  return process.env.ICPC_DATA_DIR
    ? path.resolve(process.env.ICPC_DATA_DIR, "rooms")
    : path.resolve(process.cwd(), "data", "rooms");
}

/** Write through a temporary file, so a crash never leaves half a file. */
export function writeFileAtomic(filePath: string, content: string): void {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}
