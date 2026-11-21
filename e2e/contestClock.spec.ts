import { expect, test } from "@playwright/test";

test("the tab title shows the time left while the contest runs", async ({ browser }) => {
  // Notifications are allowed up front, so Notify me needs no browser prompt.
  const alice = await (await browser.newContext({ permissions: ["notifications"] })).newPage();

  await alice.goto("/");
  await alice.getByLabel("Your name").fill("Alice");
  await alice.getByRole("button", { name: "Create a new room" }).click();

  const code = (await alice.getByTestId("room-code").textContent()) as string;

  await expect(alice).toHaveTitle(`${code} · ICPC Live`);

  // --- Notify me, then start the default five-hour contest ---------------------------
  await alice.getByTestId("contest-clock-button").click();
  await alice.getByLabel("Notify me").check();
  await expect(alice.getByLabel("Notify me")).toBeChecked();
  await alice.getByRole("button", { name: "Start contest" }).click();

  const countdown = new RegExp(`^4:59:\\d\\d · ${code} · ICPC Live$`);

  await expect(alice).toHaveTitle(countdown);

  // It ticks with the clock.
  const first = await alice.title();

  await expect(alice).not.toHaveTitle(first);
  await expect(alice).toHaveTitle(countdown);

  // --- After a reload: still counting, and the choice to be notified is kept ------------
  // (Read from storage: headless Chromium reports the permission as denied on
  // reload, so the switch itself would show off there.)
  await alice.reload();
  await expect(alice).toHaveTitle(countdown);
  expect(await alice.evaluate(() => window.localStorage.getItem("icpc.clockNotify"))).toBe("on");

  // --- Ending the contest puts the plain title back ------------------------------------
  await alice.getByTestId("contest-clock-button").click();
  await alice.getByRole("button", { name: "End contest" }).click();
  await alice.locator("dialog.modal").getByRole("button", { name: "End contest" }).click();
  await expect(alice).toHaveTitle(`${code} · ICPC Live`);
});
