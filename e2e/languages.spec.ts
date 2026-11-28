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
async function createFile(page: Page, name: string, lines: string[]): Promise<void> {
  await page.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await page.getByLabel("New file name").fill(name);
  await page.getByLabel("New file name").press("Enter");
  await expect(page.locator(".editor-path")).toHaveText(name);
  await page.locator(".editor-host").click();

  for (const [index, line] of lines.entries()) {
    if (index > 0) await page.keyboard.press("Enter");
    await page.keyboard.insertText(line);
  }
}

test("a JavaScript file written for Codeforces' V8 runs for everyone, coloured as JavaScript", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");
  const errors: string[] = [];

  for (const page of [alice, bob]) {
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
  }

  // readline() and print(), as Codeforces' "JavaScript" option offers them.
  await createFile(alice, "a.js", [
    'const [a, b] = readline().split(" ").map(Number);',
    'print("sum=" + (a + b));',
  ]);

  for (const page of [alice, bob]) {
    // Monaco marks the element it was created in with the model's language.
    await expect(page.locator(".editor-host [data-mode-id], .editor-host[data-mode-id]").first()).toHaveAttribute(
      "data-mode-id",
      "javascript"
    );
  }

  await alice.getByRole("tab", { name: "Input" }).click();
  await alice.getByLabel("Program input").fill("20 22\n");
  await alice.getByRole("button", { name: "Run", exact: true }).click();

  for (const page of [alice, bob]) {
    await expect(page.getByTestId("run-output")).toContainText("sum=42", { timeout: 30_000 });
    await expect(page.getByTestId("run-output")).toContainText("Exit code: 0");
  }

  // A JSON file is coloured as JSON too.
  await createFile(alice, "data.json", ['{"a": [1, 2]}']);
  await expect(bob.locator(".editor-host [data-mode-id], .editor-host[data-mode-id]").first()).toHaveAttribute(
    "data-mode-id",
    "json"
  );

  // Monaco's JavaScript and JSON language services need workers the app
  // does not ship; they are switched off, so nothing fails in the background.
  expect(errors).toEqual([]);
});
