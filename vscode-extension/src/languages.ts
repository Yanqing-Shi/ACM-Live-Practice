// Which files the server runs. No `vscode` import: this is unit-tested with
// plain Node.

/**
 * The file endings the server runs, in the order it looks for a helper
 * program such as `gen.*` (as `PROGRAM_EXTENSIONS` in the server's
 * `sandbox/languages.ts`).
 */
export const PROGRAM_EXTENSIONS: readonly string[] = [
  "cpp",
  "c",
  "py",
  "java",
  "kt",
  "js",
  "pl",
  "rb",
  "php",
  "pike",
  "pas",
  "rs",
  "go",
];

/** The languages whose files run, for messages: "Only … files can be run". */
export const RUNNABLE_LANGUAGES =
  "C++, C, Python, Java, Kotlin, JavaScript, Perl, Ruby, PHP, Pike, Pascal, Rust and Go";

const RUNNABLE = new RegExp(`\\.(${PROGRAM_EXTENSIONS.join("|")})$`);

export function isRunnablePath(path: string): boolean {
  return RUNNABLE.test(path);
}
