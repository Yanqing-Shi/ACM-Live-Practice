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

async function createFile(page: Page, path: string): Promise<void> {
  await page.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await page.getByLabel("New file name").fill(path);
  await page.getByLabel("New file name").press("Enter");
  await expect(page.locator(".editor-path")).toHaveText(path);
}

/**
 * Types text into the focused editor one line at a time: inserting several
 * lines at once only works in Chromium (Firefox inserts a composition that
 * contains a line break twice).
 */
async function typeLines(page: Page, lines: string[]): Promise<void> {
  for (const [index, line] of lines.entries()) {
    if (index > 0) await page.keyboard.press("Enter");
    if (line) await page.keyboard.insertText(line);
  }
}

/** The text of the editor line holding the shared caret, and the part before the caret. */
async function sharedCaret(page: Page): Promise<{ line: string; before: string } | null> {
  return page.evaluate(() => {
    const caret = document.querySelector(".editor-host .remote-caret");
    const line = caret?.closest(".view-line");

    if (!caret || !line) return null;

    const clean = (text: string) => text.replace(/\u00a0/g, " ");
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let before = "";

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (caret.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) {
        before += node.textContent || "";
      }
    }

    return { line: clean(line.textContent || ""), before: clean(before) };
  });
}

function editorLine(page: Page, text: string) {
  return page.locator(".editor-host .view-line", { hasText: text });
}

function lineNumber(page: Page, line: number) {
  return page.locator(".editor-host .line-numbers", { hasText: new RegExp(`^${line}$`) });
}

test("observers see the controller's caret and selection; anyone can point at lines", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");

  await createFile(alice, "main.txt");
  await alice.locator(".editor-host").click();
  await typeLines(alice, ["alpha = 1", "beta = 2", "gamma = 3", "delta = 4"]);
  await expect(editorLine(bob, "delta = 4")).toBeVisible();

  // --- Alice moves her cursor; Bob sees the caret in the same place ------------------
  await alice.keyboard.press("Control+Home");
  await alice.keyboard.press("ArrowDown");
  await alice.keyboard.press("ArrowDown");
  await alice.keyboard.press("ArrowRight");
  await alice.keyboard.press("ArrowRight");

  await expect.poll(() => sharedCaret(bob)).toEqual({ line: "gamma = 3", before: "ga" });
  // Nobody sees their own cursor drawn a second time.
  await expect(alice.locator(".editor-host .remote-caret")).toHaveCount(0);

  // --- A selection is highlighted, and hovering it names whose it is -----------------
  await alice.keyboard.press("Shift+End");
  await expect.poll(() => sharedCaret(bob)).toEqual({ line: "gamma = 3", before: "gamma = 3" });

  const selection = bob.locator(".editor-host .remote-selection");

  await expect(selection).toHaveCount(1);

  const box = await selection.boundingBox();

  expect(box).not.toBeNull();
  await bob.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect(bob.locator(".monaco-hover").filter({ hasText: "Alice" })).toBeVisible();

  // --- Bob clicks a line number: everyone sees that line highlighted with his name ----
  await lineNumber(bob, 2).click();

  await expect(editorLine(alice, "beta = 2").locator(".remote-pointer-label")).toHaveText("Bob");
  await expect(alice.locator(".editor-host .remote-pointer")).toHaveCount(1);
  // He sees it himself too, exactly as the others do.
  await expect(editorLine(bob, "beta = 2").locator(".remote-pointer-label")).toHaveText("Bob");

  // It fades away after a few seconds, for everyone.
  await expect(alice.locator(".editor-host .remote-pointer")).toHaveCount(0, { timeout: 10_000 });
  await expect(bob.locator(".editor-host .remote-pointer")).toHaveCount(0, { timeout: 10_000 });

  // --- A pointer in a file Bob is not looking at raises a hint ------------------------
  await createFile(alice, "other.txt");
  await alice.locator(".editor-host").click();
  await typeLines(alice, ["first", "second"]);
  await expect(editorLine(bob, "second")).toBeVisible();

  // Bob looks at main.txt on his own; Alice stays in other.txt.
  await bob.locator('.tree-row[data-path="main.txt"]').click();
  await expect(bob.locator(".editor-path")).toHaveText("main.txt");
  await expect(bob.getByRole("button", { name: "Follow Alice" })).toBeVisible();

  // Alice points from the editor's context menu. Monaco ignores a release
  // that comes the instant the menu opens, so the click takes a moment.
  await editorLine(alice, "second").click({ button: "right" });
  await alice.getByRole("menuitem", { name: "Point Here for Everyone" }).click({ delay: 50 });
  await expect(editorLine(alice, "second").locator(".remote-pointer-label")).toHaveText("Alice");

  const hint = bob.getByRole("status").filter({ hasText: "Alice is pointing at line 2 of other.txt" });

  await expect(hint).toBeVisible();
  // Nothing moved by itself.
  await expect(bob.locator(".editor-path")).toHaveText("main.txt");

  await hint.getByRole("button", { name: "Show" }).click();
  await expect(bob.locator(".editor-path")).toHaveText("other.txt");
  await expect(editorLine(bob, "second").locator(".remote-pointer-label")).toHaveText("Alice");
  await expect(hint).toBeHidden();
});

test("following scrolls only when the caret leaves the view; scrolling by hand pauses it", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");
  // Each row ends with ";", so "row 1;" never matches inside "row 10;".
  const lines = Array.from({ length: 80 }, (_, index) => `row ${index + 1};`);

  await createFile(alice, "long.txt");
  await alice.locator(".editor-host").click();
  await typeLines(alice, lines);

  // Bob's editor followed the caret down to the last line.
  await expect.poll(() => sharedCaret(bob)).toEqual({ line: "row 80;", before: "row 80;" });

  // Back to the top: the caret left Bob's view, so his editor scrolls to it.
  await alice.keyboard.press("Control+Home");
  await expect.poll(() => sharedCaret(bob)).toEqual({ line: "row 1;", before: "" });

  // Bob scrolls down by hand: following pauses.
  await bob.locator(".editor-host").hover();
  await bob.mouse.wheel(0, 1500);

  const followButton = bob.getByRole("button", { name: "Follow Alice" });

  await expect(followButton).toBeVisible();
  await expect(editorLine(bob, "row 1;")).toHaveCount(0);

  // Alice moves on; Bob's view stays where he put it.
  await alice.keyboard.press("ArrowDown");
  await alice.keyboard.press("End");
  await alice.waitForTimeout(600);
  await expect(editorLine(bob, "row 2;")).toHaveCount(0);

  // Follow brings him back to her caret.
  await followButton.click();
  await expect.poll(() => sharedCaret(bob)).toEqual({ line: "row 2;", before: "row 2;" });
  await expect(followButton).toBeHidden();
});
