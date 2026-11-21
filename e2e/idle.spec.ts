import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * A server of its own, so that control passes after seconds instead of a
 * minute. The system picks its port, which the server prints.
 */
async function startServer(env: Record<string, string>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-e2e-idle-"));
  const child = spawn("node", ["backend/dist/index.js"], {
    env: { ...process.env, PORT: "0", ICPC_DATA_DIR: dataDir, RUNNER_MODE: "direct", NODE_ENV: "test", ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let output = "";

    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();

      const match = /Server is running on port (\d+)/.exec(output);

      if (match) resolve(Number(match[1]));
    });
    child.once("exit", (code) => reject(new Error(`The server stopped (${code}): ${output}`)));
  });

  return {
    baseURL: `http://127.0.0.1:${port}`,
    async stop(): Promise<void> {
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
          child.kill("SIGKILL");
        });
      }

      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function join(
  browser: Browser,
  contexts: BrowserContext[],
  baseURL: string,
  room: string,
  name: string
): Promise<Page> {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();

  contexts.push(context);
  await page.goto(room ? `/r/${room}` : "/");
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: room ? "Join room" : "Create a new room" }).click();
  await expect(page.getByTestId("room-code")).toBeVisible();
  return page;
}

test("control passes to the teammate who asked once the controller stays idle", async ({ browser }) => {
  const server = await startServer({ ICPC_IDLE_HANDOVER_MS: "3000" });
  const contexts: BrowserContext[] = [];

  try {
    const alice = await join(browser, contexts, server.baseURL, "", "Alice");
    const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
    const bob = await join(browser, contexts, server.baseURL, code, "Bob");

    await alice.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
    await alice.getByLabel("New file name").fill("main.py");
    await alice.getByLabel("New file name").press("Enter");
    await expect(alice.getByText("You are editing")).toBeVisible();

    await bob.getByRole("button", { name: "Request control" }).click();

    // Both see the countdown: Bob as his own banner, Alice in the request.
    await expect(bob.getByTestId("control-countdown")).toContainText(
      /^Control passes to you in 0:0\d unless Alice acts\.$/
    );
    await expect(alice.getByRole("alert").filter({ hasText: "Bob is asking for control." })).toContainText(
      /Control passes to Bob in 0:0\d unless you type, run code or decline\./
    );

    // Alice does nothing more.
    await expect(bob.getByText("You have control")).toBeVisible();
    await expect(bob.getByTestId("control-countdown")).toHaveCount(0);
    await expect(alice.getByTestId("readonly-chip")).toContainText("Bob has control");

    await alice.getByRole("tab", { name: "Activity" }).click();
    await expect(alice.getByText("Control moved to Bob (Alice was idle)")).toBeVisible();
  } finally {
    for (const context of contexts) await context.close();
    await server.stop();
  }
});
