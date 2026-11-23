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

/**
 * Create a file with the tree's New File button and type its content. Each
 * line is inserted on its own: Firefox inserts a multi-line text twice. The
 * programs here have no indented lines, so auto-indent cannot change them.
 */
async function createFile(page: Page, name: string, path: string, lines: string[]): Promise<void> {
  await page.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await page.getByLabel("New file name").fill(name);
  await page.getByLabel("New file name").press("Enter");
  await expect(page.locator(".editor-path")).toHaveText(path);
  await page.locator(".editor-host").click();

  for (const [index, line] of lines.entries()) {
    if (index > 0) await page.keyboard.press("Enter");
    await page.keyboard.insertText(line);
  }
}

test("Stress test finds the input where the solution goes wrong, and everyone sees it", async ({ browser }) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");

  // Doubles its input, except from 3 on.
  await createFile(alice, "A/sol.py", "A/sol.py", ["n = int(input())", "print(n * 2 if n < 3 else n * 2 + 1)"]);
  // New files go beside the selected one, so these land in A/.
  await createFile(alice, "gen.py", "A/gen.py", ["import sys", "print(int(sys.argv[1]) % 7)"]);
  await createFile(alice, "brute.py", "A/brute.py", ["print(int(input()) * 2)"]);

  // The solution is the open file.
  await alice.locator('.tree-row[data-path="A/sol.py"]').click();
  await expect(alice.locator(".editor-path")).toHaveText("A/sol.py");
  await expect(bob.getByRole("button", { name: "Stress test" })).toBeDisabled();
  await alice.getByRole("button", { name: "Stress test" }).click();

  // gen.py and brute.py next to the solution are filled in.
  const dialog = alice.getByRole("dialog", { name: "Stress test" });

  await expect(dialog.getByLabel("Generator")).toHaveValue("A/gen.py");
  await expect(dialog.getByLabel("Brute force")).toHaveValue("A/brute.py");
  await dialog.getByLabel("First seed").fill("1");
  await dialog.getByRole("button", { name: "Start" }).click();

  for (const page of [alice, bob]) {
    // The Stress tab comes to the front by itself for everyone.
    await expect(page.getByRole("tab", { name: /^Stress/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("stress-outcome")).toHaveText("Difference found", { timeout: 30_000 });
    await expect(page.getByTestId("stress-detail")).toHaveText('Seed 3: Line 1: expected "6", found "7".');
    await expect(page.getByTestId("stress-progress")).toContainText("3 runs");
    await expect(page.locator('.tree-row[data-path="A/stress.in"]')).toBeVisible();
    await expect(page.getByRole("tab", { name: "History (1)" })).toBeVisible();
  }

  // The saved case opens from the tab.
  await alice.getByRole("button", { name: "A/stress.in" }).click();
  await expect(alice.locator(".editor-path")).toHaveText("A/stress.in");
});
