// Lint configuration for the whole repository: `npm run lint`.
//
// Correctness rules only. Formatting is left alone, and nothing here needs
// type information, so the backend, web app and extension can keep their
// own TypeScript versions.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  {
    ignores: [
      "**/node_modules/",
      "**/dist/",
      "vscode-extension/out/",
      "vscode-extension/.vscode-test/",
      "backend/data/",
      "test-results/",
      "playwright-report/",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // Names and paths are checked for control characters on purpose, and
      // test logs are stripped of colour codes, so such regexes are intended.
      "no-control-regex": "off",
    },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["web/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  }
);
