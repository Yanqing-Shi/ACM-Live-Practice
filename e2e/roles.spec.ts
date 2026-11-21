import { expect, test, type Browser, type Page } from "@playwright/test";

async function openAs(browser: Browser, path: string): Promise<Page> {
  // A separate context per person: its own storage, like a separate computer.
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto(path);
  return page;
}

async function joinByCode(browser: Browser, code: string, name: string, asCoach = false): Promise<Page> {
  const page = await openAs(browser, "/");

  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("Team code").fill(code);

  if (asCoach) await page.getByRole("checkbox", { name: /Join as coach/ }).check();

  await page.getByRole("button", { name: "Join room" }).click();
  await expect(page.getByTestId("room-code")).toBeVisible();
  return page;
}

test("a coach watches the team without a seat of its own or ever holding control", async ({ browser }) => {
  const alice = await openAs(browser, "/");

  await alice.getByLabel("Your name").fill("Alice");
  await alice.getByRole("button", { name: "Create a new room" }).click();

  const code = (await alice.getByTestId("room-code").textContent()) as string;
  const bob = await joinByCode(browser, code, "Bob");
  const coach = await joinByCode(browser, code, "Carol", true);

  // The coach reads that they only watch, and has nothing to ask for.
  await expect(coach.getByTestId("readonly-chip")).toHaveText("Coach · read-only");
  await expect(coach.getByRole("button", { name: "Request control" })).toHaveCount(0);

  // Everyone sees who the coach is; control cannot be handed to them.
  const coachPill = alice.getByLabel("Members").getByRole("listitem").filter({ hasText: "Carol" });

  await expect(coachPill).toContainText("coach");
  await expect(bob.getByLabel("Members").getByRole("listitem").filter({ hasText: "Carol" })).toContainText(
    "coach"
  );
  await expect(alice.getByLabel("Members").getByRole("button", { name: "Bob", exact: true })).toBeVisible();
  await expect(coachPill.getByRole("button")).toHaveCount(0);

  // The lock is for the team; the clock is for everyone.
  await coach.getByRole("button", { name: "Room menu" }).click();
  await expect(coach.getByRole("menuitem", { name: "Leave room" })).toBeVisible();
  await expect(coach.getByRole("menuitem", { name: "Lock room" })).toHaveCount(0);
  await coach.keyboard.press("Escape");

  await coach.getByTestId("contest-clock-button").click();
  await coach.getByLabel("Contest hours").fill("1");
  await coach.getByLabel("Contest minutes").fill("15");
  await coach.getByLabel("Contest minutes").blur();
  await expect(alice.getByTestId("contest-clock")).toHaveText("1:15:00");

  // When the controller leaves, control passes over the coach to the team.
  await alice.getByRole("button", { name: "Room menu" }).click();
  await alice.getByRole("menuitem", { name: "Leave room" }).click();
  await alice.locator("dialog.modal").getByRole("button", { name: "Leave room" }).click();

  await expect(bob.getByText("You have control")).toBeVisible();
  await expect(coach.getByTestId("readonly-chip")).toHaveText("Coach · read-only");
  await expect(coach.getByText("You have control")).toHaveCount(0);
});
