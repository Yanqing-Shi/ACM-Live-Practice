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

test("with an interactor next to the solution, Run interactive judges each test and shows the conversation", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");

  // The solution always answers 42, which is right only for the first test.
  await createFile(alice, "I/sol.py", "I/sol.py", ["input()", "print(42, flush=True)"]);
  await expect(alice.getByRole("button", { name: "Run tests" })).toBeDisabled();

  // New files go beside the selected one, so these land in I/.
  await createFile(alice, "interactor.py", "I/interactor.py", [
    "import sys",
    "secret = open(sys.argv[1]).read().strip()",
    'print("guess", flush=True)',
    "reply = sys.stdin.readline().strip()",
    'sys.exit(0 if reply == secret else f"expected {secret}, got {reply}")',
  ]);
  await createFile(alice, "1.in", "I/1.in", ["42"]);
  await createFile(alice, "2.in", "I/2.in", ["7"]);

  await alice.locator('.tree-row[data-path="I/sol.py"]').click();
  await expect(alice.locator(".editor-path")).toHaveText("I/sol.py");

  // Run tests becomes Run interactive, and says why.
  const runInteractive = alice.getByRole("button", { name: "Run interactive" });

  await expect(runInteractive).toBeEnabled();
  await expect(runInteractive).toHaveAttribute("title", /against I\/interactor\.py/);
  await expect(bob.getByRole("button", { name: "Run interactive" })).toBeDisabled();
  await runInteractive.click();

  for (const page of [alice, bob]) {
    await expect(page.getByRole("tab", { name: /^Tests/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("tests-headline")).toHaveText("1 of 2 passed", { timeout: 30_000 });
    await expect(page.locator(".tests-meta")).toContainText("I/sol.py with I/interactor.py");

    const rows = page.getByLabel("Tests", { exact: true }).getByRole("button");

    await expect(rows.nth(0)).toContainText("Accepted");
    await expect(rows.nth(1)).toContainText("Wrong answer");

    // The failing test comes first: the interactor's complaint, and the conversation.
    await expect(page.getByTestId("test-difference")).toHaveText("Test 2: expected 7, got 42");

    const transcript = page.getByTestId("transcript").locator(".transcript-line");

    await expect(transcript).toHaveCount(2);
    await expect(transcript.nth(0)).toHaveText("← interactorguess");
    await expect(transcript.nth(1)).toHaveText("solution →42");
    await expect(page.getByText("Input of the interactor (I/2.in)")).toBeVisible();
  }

  await bob.getByLabel("Tests", { exact: true }).getByRole("button").nth(0).click();
  await expect(bob.getByTestId("test-difference")).toHaveText("Test 1: The interactor accepted the solution.");
});
