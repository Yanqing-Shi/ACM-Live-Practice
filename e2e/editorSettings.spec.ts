import { expect, test, type Browser, type Page } from "@playwright/test";

async function openAs(browser: Browser, path: string): Promise<Page> {
  // A separate context per person: its own storage, like a separate computer.
  const page = await (await browser.newContext()).newPage();

  await page.goto(path);
  return page;
}

function editorText(page: Page) {
  return page.locator(".editor-host .view-lines");
}

/**
 * Type text into the editor line by line. Firefox delivers a multi-line
 * insertText as one input-method composition, which Monaco inserts twice.
 */
async function insertLines(page: Page, text: string): Promise<void> {
  const lines = text.split("\n");

  for (const [index, line] of lines.entries()) {
    if (line) await page.keyboard.insertText(line);
    if (index < lines.length - 1) await page.keyboard.press("Enter");
  }
}

async function openEditorSettings(page: Page) {
  await page.getByRole("button", { name: "Room menu" }).click();
  await page.getByRole("menuitem", { name: "Editor settings…" }).click();
  return page.locator("dialog.modal");
}

test("editor settings are each member's own and survive a reload", async ({ browser }) => {
  const alice = await openAs(browser, "/");

  await alice.getByLabel("Your name").fill("Alice");
  await alice.getByRole("button", { name: "Create a new room" }).click();

  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");

  await alice.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await alice.getByLabel("New file name").fill("main.cpp");
  await alice.getByLabel("New file name").press("Enter");
  await alice.locator(".editor-host").click();
  await insertLines(alice, "int main() {\nreturn 0;\n}\n");

  const bob = await openAs(browser, `/r/${code}`);

  await bob.getByLabel("Your name").fill("Bob");
  await bob.getByRole("button", { name: "Join room" }).click();
  await expect(editorText(bob)).toContainText("return 0;");

  await expect(editorText(alice)).toHaveCSS("font-size", "14px");
  await expect(editorText(bob)).toHaveCSS("font-size", "14px");

  // --- A bigger font applies at once, to Alice's editor only -------------------
  const settings = await openEditorSettings(alice);

  await settings.getByLabel("Font size").fill("20");
  await expect(editorText(alice)).toHaveCSS("font-size", "20px");
  await settings.getByRole("button", { name: "Done" }).click();
  await expect(settings).toHaveCount(0);
  await expect(editorText(bob)).toHaveCSS("font-size", "14px");

  // --- It is kept in her browser ------------------------------------------------
  await alice.reload();
  await expect(editorText(alice)).toContainText("return 0;");
  await expect(editorText(alice)).toHaveCSS("font-size", "20px");
  await expect(editorText(bob)).toHaveCSS("font-size", "14px");

  // --- Vim keys: loaded when switched on, with the mode under the editor ----------
  await (await openEditorSettings(alice)).getByLabel("Vim keys").check();
  await alice.locator("dialog.modal").getByRole("button", { name: "Done" }).click();

  const vimStatus = alice.getByTestId("vim-status");

  await expect(vimStatus).toContainText("NORMAL");
  await alice.locator(".editor-host").click();

  // dd deletes the first line, for everyone.
  for (const key of ["g", "g", "d", "d"]) await alice.keyboard.press(key);
  await expect(editorText(bob)).not.toContainText("int main");

  await alice.keyboard.press("i");
  await expect(vimStatus).toContainText("INSERT");
  await alice.keyboard.type("// vim ");
  await alice.keyboard.press("Escape");
  await expect(vimStatus).toContainText("NORMAL");
  await expect(editorText(bob)).toContainText("// vim");
  await expect(bob.getByTestId("vim-status")).toHaveCount(0);

  // Switched off again, keys type text as usual.
  await (await openEditorSettings(alice)).getByLabel("Vim keys").uncheck();
  await alice.locator("dialog.modal").getByRole("button", { name: "Done" }).click();
  await expect(vimStatus).toHaveCount(0);
});
