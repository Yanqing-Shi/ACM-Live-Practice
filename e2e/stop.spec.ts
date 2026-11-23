import { expect, test, type Browser, type Page } from "@playwright/test";

async function join(browser: Browser, room: string, name: string): Promise<Page> {
  // A separate context per person: its own storage, like a separate computer.
  const page = await (await browser.newContext()).newPage();

  await page.goto(room ? `/r/${room}` : "/");
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: room ? "Join room" : "Create a new room" }).click();
  await expect(page.getByTestId("room-code")).toBeVisible();
  return page;
}

test("an endless program's output reaches everyone as it runs; Stop ends it, and the whole team sees that", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");
  const run = alice.getByRole("button", { name: "Run", exact: true });
  const stop = alice.getByRole("button", { name: "Stop", exact: true });

  // The loop is one line, so the editor's auto-indent cannot change the program.
  await alice.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await alice.getByLabel("New file name").fill("loop.py");
  await alice.getByLabel("New file name").press("Enter");
  await expect(alice.locator(".editor-path")).toHaveText("loop.py");
  await alice.locator(".editor-host").click();
  await alice.keyboard.insertText("import time");
  await alice.keyboard.press("Enter");
  await alice.keyboard.insertText('while True: print("tick", flush=True); time.sleep(0.2)');

  await run.click();

  // While it runs, Run is Stop for the member with control, and only for them.
  await expect(stop).toBeEnabled();
  await expect(run).toHaveCount(0);
  await expect(bob.getByRole("button", { name: "Running…" })).toBeDisabled();
  await expect(bob.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);

  // What it flushes reaches everyone while it runs, long before it ends.
  for (const page of [alice, bob]) {
    await expect(page.getByTestId("run-output")).toContainText(/stdout:\ntick\n/);
    await expect(page.locator(".output-meta .badge")).toHaveText("Running");
  }

  await stop.click();

  for (const page of [alice, bob]) {
    await expect(page.getByTestId("run-output")).toContainText("[Stopped by Alice]");
    await expect(page.getByTestId("run-output")).toContainText("The program was stopped after");
    await expect(page.locator(".output-meta .badge")).toHaveText("Stopped");
    await expect(page.getByRole("tab", { name: "History (1)" })).toBeVisible();
  }

  // Once it has stopped, the button is Run again.
  await expect(run).toBeEnabled();
});
