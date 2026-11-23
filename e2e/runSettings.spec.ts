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
async function createFile(page: Page, path: string, lines: string[]): Promise<void> {
  await page.getByLabel("Workspace files").getByRole("button", { name: "New File" }).click();
  await page.getByLabel("New file name").fill(path);
  await page.getByLabel("New file name").press("Enter");
  await expect(page.locator(".editor-path")).toHaveText(path);
  await page.locator(".editor-host").click();

  for (const [index, line] of lines.entries()) {
    if (index > 0) await page.keyboard.press("Enter");
    await page.keyboard.insertText(line);
  }
}

test("the controller switches the room to C++20 with a 2 s limit, and code that needs it runs for everyone", async ({
  browser,
}) => {
  const alice = await join(browser, "", "Alice");
  const code = ((await alice.getByTestId("room-code").textContent()) as string).replace("-", "");
  const bob = await join(browser, code, "Bob");
  const run = alice.getByRole("button", { name: "Run", exact: true });

  // consteval and std::ranges are C++20: the default, C++17, has neither.
  await createFile(alice, "A/main.cpp", [
    "#include <algorithm>",
    "#include <iostream>",
    "#include <vector>",
    "consteval int answer() { return 42; }",
    'int main() { std::vector<int> v{3, 1, 2}; std::ranges::sort(v); std::cout << "answer=" << answer() << v[0] << std::endl; }',
  ]);

  for (const page of [alice, bob]) {
    await expect(page.getByTestId("run-settings-summary")).toHaveText("C++17 · release · 3 s");
  }

  await run.click();

  for (const page of [alice, bob]) {
    await expect(page.getByTestId("run-output")).toContainText("[Compile failed]", { timeout: 30_000 });
    await expect(page.getByTestId("run-output")).toContainText("[C++17, release]");
  }

  // Everyone can look; only the member with control can change them.
  await bob.getByRole("button", { name: /^Run settings/ }).click();
  await expect(bob.getByRole("dialog", { name: "Run settings" })).toContainText(
    "Only the member with control can change them."
  );
  await expect(bob.getByRole("radio", { name: "C++20" })).toBeDisabled();
  await expect(bob.getByRole("radio", { name: "C++17" })).toHaveAttribute("aria-checked", "true");

  await alice.getByRole("button", { name: /^Run settings/ }).click();
  await alice.getByRole("radio", { name: "C++20" }).click();
  await expect(alice.getByRole("radio", { name: "C++20" })).toHaveAttribute("aria-checked", "true");
  await alice.getByLabel("Time limit").fill("2");
  await alice.getByLabel("Time limit").press("Enter");
  await alice.keyboard.press("Escape");
  await expect(alice.getByRole("dialog", { name: "Run settings" })).toBeHidden();

  // Bob's open settings follow the change.
  await expect(bob.getByRole("radio", { name: "C++20" })).toHaveAttribute("aria-checked", "true");
  await expect(bob.getByTestId("run-settings-summary")).toHaveText("C++20 · release · 2 s");
  await expect(bob.getByLabel("Time limit")).toHaveValue("2");

  await expect(run).toBeEnabled();
  await run.click();

  for (const page of [alice, bob]) {
    await expect(page.getByTestId("run-output")).toContainText("answer=421", { timeout: 30_000 });
    await expect(page.getByTestId("run-output")).toContainText("[C++20, release, time limit 2 s]");
  }
});
