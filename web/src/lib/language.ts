/** Monaco language id for a workspace path. */
export function editorLanguageForPath(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();

  switch (extension) {
    case "cpp":
    case "cc":
    case "cxx":
    case "h":
    case "hpp":
      return "cpp";
    case "c":
      return "c";
    case "py":
      return "python";
    case "java":
      return "java";
    case "kt":
      return "kotlin";
    case "js":
      return "javascript";
    case "pl":
      return "perl";
    case "rb":
      return "ruby";
    case "php":
      return "php";
    // Monaco has no Pike colouring; its syntax is close to C's.
    case "pike":
      return "c";
    case "pas":
    case "pp":
      return "pascal";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "md":
      return "markdown";
    case "json":
      return "json";
    default:
      return "plaintext";
  }
}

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
