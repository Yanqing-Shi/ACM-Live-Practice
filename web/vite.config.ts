import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig } from "vitest/config";

const backend = process.env.ICPC_BACKEND_URL || "http://localhost:3001";

// monaco-vim (Vim keys, loaded only when a member turns them on) predates the
// `exports` map of monaco-editor 0.56. Its "browser" entry is a UMD build
// that expects a global `monaco`, and its ES build imports Monaco's files as
// "monaco-editor/esm/vs/...", which 0.56 serves as "monaco-editor/...".
// These aliases use the ES build and map those paths, so it shares the one
// Monaco instance the editor uses.
const monacoVimEsm = path.join(
  path.dirname(createRequire(import.meta.url).resolve("monaco-vim")),
  "index.mjs"
);

// In development the page is served by Vite and talks to the backend through
// this proxy, so the browser sees one origin exactly as it does in production.
export default defineConfig({
  plugins: [react()],
  define: {
    // npm sets this to the version in web/package.json for every script.
    __APP_VERSION__: JSON.stringify(process.env.npm_package_version || "dev"),
  },
  resolve: {
    alias: [
      { find: /^monaco-vim$/, replacement: monacoVimEsm },
      { find: /^monaco-editor\/esm\/vs\/(.*)$/, replacement: "monaco-editor/$1" },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      "/ws": { target: backend, ws: true },
      "/rooms": backend,
      "/health": backend,
    },
  },
  build: {
    chunkSizeWarningLimit: 6000,
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
