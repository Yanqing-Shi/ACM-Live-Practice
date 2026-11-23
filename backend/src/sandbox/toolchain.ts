// Optional parts of the toolchain that run settings depend on. Each is
// looked for once, the first time it is needed, and remembered.
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

let sanitizers: boolean | undefined;

/**
 * Whether g++ can link the debug build's sanitizers. Their runtime
 * libraries come with GCC's development files on Debian and Ubuntu, but a
 * minimal system, or MinGW on Windows, may lack them. The jail compiles with
 * the same /usr as the server, so the server's g++ answers for both.
 */
export function sanitizersAvailable(): boolean {
  if (sanitizers === undefined) {
    sanitizers = ["libasan.so", "libubsan.so"].every((library) => {
      const result = spawnSync("g++", [`-print-file-name=${library}`], {
        encoding: "utf8",
        timeout: 5000,
      });
      // Without the library, g++ prints the bare name back.
      const found = (result.stdout || "").trim();

      return result.status === 0 && path.isAbsolute(found) && fs.existsSync(found);
    });
  }

  return sanitizers;
}
