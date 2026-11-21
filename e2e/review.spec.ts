import { expect, test, type Browser, type Page } from "@playwright/test";

async function enter(browser: Browser, name: string, code?: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();

  await page.goto(code ? `/r/${code}` : "/");
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: code ? "Join room" : "Create a new room" }).click();
  await expect(page.getByTestId("room-code")).toBeVisible();
  return page;
}

/**
 * Type into the editor one line at a time: Firefox delivers a multi-line
 * insertText as one composition, which Monaco would insert twice.
 */
async function insertLines(page: Page, text: string): Promise<void> {
  const lines = text.split("\n");

  for (const [index, line] of lines.entries()) {
    if (line) await page.keyboard.insertText(line);
    if (index < lines.length - 1) await page.keyboard.press("Enter");
  }
}

function editorText(page: Page) {
  return page.locator(".editor-host .view-lines");
}

async function openReview(page: Page) {
  await page.getByRole("button", { name: "Room menu" }).click();
  await page.getByRole("menuitem", { name: "Review…" }).click();

  const review = page.getByRole("dialog", { name: "Review" });

  await expect(review).toBeVisible();
  return review;
}

test("the review shows keyboard time and runs, and restores a file as it was run", async ({
  browser,
}) => {
  const alice = await enter(browser, "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await enter(browser, "Bob", code);

  // --- Alice writes and runs a program, then changes it ------------------------------
  await alice.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await alice.getByLabel("New file name").fill("A/main.py");
  await alice.getByLabel("New file name").press("Enter");
  await alice.locator(".editor-host").click();
  await insertLines(alice, "print(6 * 7)");
  await expect(editorText(bob)).toContainText("print(6 * 7)");

  await alice.getByRole("button", { name: "Run", exact: true }).click();
  await expect(alice.getByTestId("run-output")).toContainText("42", { timeout: 30_000 });

  await alice.locator(".editor-host").click();
  await alice.keyboard.press("ControlOrMeta+A");
  await insertLines(alice, "print('changed')");
  await expect(editorText(bob)).toContainText("changed");

  // --- The review ----------------------------------------------------------------------
  const review = await openReview(alice);

  await expect(review.getByRole("img", { name: /^Alice had the keyboard for/ })).toBeVisible();
  await expect(review.getByRole("img", { name: /^Bob had the keyboard for 0 s$/ })).toBeVisible();
  await expect(review.getByText("A/main.py").first()).toBeVisible();

  const row = review.getByRole("row", { name: /A\/main\.py/ });

  await expect(row).toContainText("Finished");

  // The file as it was run, not as it is now.
  await row.getByRole("button", { name: "View source" }).click();

  const source = alice.getByRole("dialog", { name: /^A\/main\.py, run at/ });

  await expect(source.getByTestId("run-source")).toHaveText("print(6 * 7)");
  await alice.keyboard.press("Escape");
  await expect(source).toBeHidden();

  // Restore asks first, and can keep the current file by restoring a copy.
  await row.getByRole("button", { name: "Restore", exact: true }).click();

  const confirm = alice.getByRole("dialog", { name: "Restore A/main.py?" });

  await confirm.getByRole("button", { name: "Restore as a copy" }).click();
  await expect(review).toBeHidden();

  for (const page of [alice, bob]) {
    await expect(page.locator('.tree-row[data-path="A/main.restored.py"]')).toBeVisible();
    await expect(editorText(page)).toContainText("print(6 * 7)");
  }

  // --- An observer sees the same review, but cannot restore ------------------------
  const bobReview = await openReview(bob);
  const bobRow = bobReview.getByRole("row", { name: /A\/main\.py/ });

  await expect(bobRow.getByRole("button", { name: "View source" })).toBeVisible();
  await expect(bobRow.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);
  await expect(bobReview.getByText("Only the member with control can restore a file.")).toBeVisible();
});
