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

/** Where the image installs PyPy (Debian's `pypy3` package); the jail sees it through /usr. */
export const SANDBOX_PYPY = "/usr/bin/pypy3";

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The file PATH finds for `command`, as a shell would, or null. */
export function findOnPath(
  command: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const names = platform === "win32" ? [`${command}.exe`, `${command}.cmd`, command] : [command];

  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);

      if (isExecutableFile(file)) return file;
    }
  }

  return null;
}

const pypy = new Map<boolean, boolean>();

/**
 * Whether PyPy can run Python files: at its fixed path for the jail, or on
 * PATH without a sandbox. Optional: the server works without it, and the
 * run settings only offer it where it is.
 */
export function pypyAvailable(sandboxed: boolean): boolean {
  let found = pypy.get(sandboxed);

  if (found === undefined) {
    found = sandboxed ? isExecutableFile(SANDBOX_PYPY) : findOnPath("pypy3") !== null;
    pypy.set(sandboxed, found);
  }

  return found;
}
