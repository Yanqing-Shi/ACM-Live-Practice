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
 * line is inserted on its own: Firefox inserts a multi-line text twice.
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

test("Run tests judges every sample test, and the whole team sees the verdicts", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");
  const runTests = alice.getByRole("button", { name: "Run tests" });

  // The solution prints the sum; the second test's answer is wrong on purpose.
  await createFile(alice, "A/sol.py", "A/sol.py", ["print(sum(map(int, input().split())))"]);
  await expect(runTests).toBeDisabled();
  await expect(runTests).toHaveAttribute("title", /1\.in with the input and 1\.ans/);

  // New files go beside the selected one, so these land in A/.
  await createFile(alice, "1.in", "A/1.in", ["1 2"]);
  await createFile(alice, "1.ans", "A/1.ans", ["3"]);
  await createFile(alice, "2.in", "A/2.in", ["2 2"]);
  await createFile(alice, "2.ans", "A/2.ans", ["5"]);

  // Tests belong to a solution: open it again, then run them.
  await alice.locator('.tree-row[data-path="A/sol.py"]').click();
  await expect(alice.locator(".editor-path")).toHaveText("A/sol.py");
  await expect(bob.getByRole("button", { name: "Run tests" })).toBeDisabled();
  await expect(runTests).toBeEnabled();
  await runTests.click();

  for (const page of [alice, bob]) {
    // The Tests tab comes to the front by itself for everyone.
    await expect(page.getByRole("tab", { name: /^Tests/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("tests-headline")).toHaveText("1 of 2 passed", { timeout: 30_000 });
    await expect(page.getByRole("tab", { name: "Tests (1/2)" })).toBeVisible();

    const rows = page.getByLabel("Tests", { exact: true }).getByRole("button");

    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Accepted");
    await expect(rows.nth(1)).toContainText("Wrong answer");

    // The failing test is shown first, with where the output went wrong.
    await expect(rows.nth(1)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("test-difference")).toHaveText(
      'Test 2: Line 1: expected "5", found "4".'
    );

    const diff = page.getByTestId("output-diff");

    await expect(diff.locator(".original-in-monaco-diff-editor .view-lines")).toHaveText("5");
    await expect(diff.locator(".modified-in-monaco-diff-editor .view-lines")).toHaveText("4");
    await expect(page.getByRole("tab", { name: "History (1)" })).toBeVisible();
  }

  // Picking the passing test shows its result instead.
  await bob.getByLabel("Tests", { exact: true }).getByRole("button").nth(0).click();
  await expect(bob.getByTestId("test-difference")).toHaveText(
    "Test 1: The output matches the expected output."
  );
});
