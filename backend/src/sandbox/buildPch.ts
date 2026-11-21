import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { allCppProfiles, CPP_PROFILE, precompileCommand, type CppProfile } from "./languages";

// Precompiles bits/stdc++.h for C++ compiles, which then find it through
// `-I <dir>/<profile>` (see `compileCommand`). The Docker image runs this once,
// for the default run settings (C++17):
//
//   node dist/sandbox/buildPch.js /usr/local/lib/icpc-pch
//
// Name the profiles to precompile others as well, about 100 MB each; compiles
// with settings that have none work as before, only slower:
//
//   node dist/sandbox/buildPch.js /usr/local/lib/icpc-pch cpp17-release cpp20-release
//
// On a development machine, build into any directory and point ICPC_PCH_DIR
// at it. The header must be rebuilt whenever g++ or the profile's flags change.

/** The system's `bits/stdc++.h`, as g++ finds it with the profile's flags. */
export function findSystemHeader(profile: CppProfile): string {
  const result = spawnSync(
    "g++",
    [...profile.flags, "-x", "c++", "-E", "-H", "-o", os.devNull, "-"],
    { input: "#include <bits/stdc++.h>\n", encoding: "utf8" }
  );
  // -H lists each header read on stderr, after one dot per level of nesting.
  const line = (result.stderr || "").split("\n").find((entry) => entry.startsWith(". "));

  if (result.status !== 0 || !line) {
    throw new Error(
      `g++ could not find bits/stdc++.h: ${result.error?.message || result.stderr}`
    );
  }

  return line.slice(2).trim();
}

/**
 * Precompile `bits/stdc++.h` for the profile into `<dir>/<profile>/bits/`,
 * next to a copy of the header, which GCC reads instead if it ever cannot use
 * the precompiled one. Returns the path of the `.gch` file.
 */
export function buildPrecompiledHeader(
  dir: string,
  profile: CppProfile = CPP_PROFILE
): string {
  const bitsDir = path.join(dir, profile.name, "bits");
  const header = path.join(bitsDir, "stdc++.h");
  const output = `${header}.gch`;
  // Written under another name first, so a compile never finds half a file.
  const partial = `${output}.partial`;

  fs.mkdirSync(bitsDir, { recursive: true });
  fs.copyFileSync(findSystemHeader(profile), header);

  const [command, ...args] = precompileCommand(profile, header, partial);
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });

  if (result.status !== 0) {
    fs.rmSync(partial, { force: true });
    throw new Error(
      `Precompiling ${header} failed` + (result.error ? `: ${result.error.message}` : "")
    );
  }

  fs.renameSync(partial, output);
  return output;
}

/** The profiles named on the command line, or the default one when none is named. */
export function profilesNamed(names: readonly string[]): CppProfile[] {
  if (names.length === 0) return [CPP_PROFILE];

  const known = allCppProfiles();

  return names.map((name) => {
    const profile = known.find((candidate) => candidate.name === name);

    if (!profile) {
      throw new Error(
        `Unknown profile "${name}". Known profiles: ${known.map((each) => each.name).join(", ")}`
      );
    }

    return profile;
  });
}

if (require.main === module) {
  const [dir, ...names] = process.argv.slice(2);

  if (!dir) {
    console.error("Usage: node buildPch.js <directory> [profile...]");
    process.exit(2);
  }

  try {
    for (const profile of profilesNamed(names)) {
      const output = buildPrecompiledHeader(path.resolve(dir), profile);
      const megabytes = fs.statSync(output).size / (1024 * 1024);

      console.log(`Precompiled ${output} (${megabytes.toFixed(0)} MB)`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
