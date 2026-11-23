import { defineConfig, devices } from "@playwright/test";
import os from "os";
import path from "path";

const port = Number(process.env.E2E_PORT || 3217);
const dataDir = path.join(os.tmpdir(), `icpc-e2e-${process.pid}`);

// The end-to-end test drives the built web app served by the real backend.
// Run `npm run build` first; `npm run test:e2e` does that for you.
export default defineConfig({
  testDir: "e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  // On GitHub, failures are also reported as annotations on the run.
  reporter: process.env.GITHUB_ACTIONS ? [["list"], ["github"]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  // Every spec runs in each engine a teammate might use: Chrome or Edge,
  // Firefox, Safari. One worker runs them all in turn, because the specs
  // share one server and are timing-sensitive. `--project=firefox` picks one.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    command: "node backend/dist/index.js",
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: false,
    env: {
      PORT: String(port),
      ICPC_DATA_DIR: dataDir,
      RUNNER_MODE: "direct",
      NODE_ENV: "test",
      // Every spec creates its room from this one address, in each browser in
      // turn: more than the default 20 rooms in 10 minutes.
      ICPC_ROOM_CREATE_LIMIT: "1000",
    },
  },
});
