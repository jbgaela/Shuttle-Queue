import { routeApi } from "./api-fixture";
import { expect, test, type Page } from "@playwright/test";
import { mockGuidedApi } from "./guided-fixtures";

async function openQueue(page: Page, playerCount: number) {
  await routeApi(page, "**/api/v2/**", (route) => mockGuidedApi(route, playerCount));
  await page.goto("/");
  await page.getByRole("button", { name: "Queue" }).click();
}

test("the queue entry workflow keeps the sign-in action available without creating a match", async ({
  page,
}) => {
  await routeApi(page, "**/api/v2/auth/me", (route) =>
    route.fulfill({
      status: 401,
      json: { error: { code: "AUTH_REQUIRED", message: "Sign in required" } },
    }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Badminton Queueing System" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
  await expect(page.getByText("Courts at a glance.")).toHaveCount(0);
});

test("the Guided banner requests a suggestion without creating a match", async ({ page }) => {
  await openQueue(page, 4);
  const createdRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/matches"))
      createdRequests.push(request.url());
  });

  const banner = page.getByRole("region", { name: "Guided matchup available" });
  await expect(banner).toBeVisible();

  await banner.getByRole("button", { name: "Generate Guided lineup" }).click();
  await expect(page.getByRole("combobox", { name: "Match mode" })).toHaveValue("GUIDED");
  await expect(page.getByRole("button", { name: "Start match" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Queue matchup" })).toBeVisible();
  expect(createdRequests).toEqual([]);
});

for (const playerCount of [0, 10]) {
  test(`Queue pagination hides navigation for ${playerCount} players`, async ({ page }) => {
    await openQueue(page, playerCount);

    await expect(page.getByText("Page 1 of 1 · 10 per page")).toBeVisible();
    await expect(page.getByRole("button", { name: "Previous page" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next page" })).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: /^Select Guided Player/ })).toHaveCount(
      playerCount,
    );
  });
}

test("Queue pagination keeps ten players per page and clamps when the last page shrinks", async ({
  page,
}) => {
  await openQueue(page, 11);

  await expect(page.getByText("Page 1 of 2 · 10 per page")).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous page" })).toHaveCount(0);
  await page.getByRole("button", { name: "Next page" }).focus();
  await page.keyboard.press("Enter");

  const lastPageLabel = page.getByText("Page 2 of 2 · 10 per page");
  await expect(lastPageLabel).toBeFocused();
  await expect(page.getByRole("button", { name: "Previous page" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next page" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: /^Select Guided Player/ })).toHaveCount(1);
  await expect(page.getByRole("checkbox", { name: "Select Guided Player 11" })).toBeVisible();

  await page.getByRole("button", { name: "Previous page" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Page 1 of 2 · 10 per page")).toBeFocused();

  await page.getByRole("button", { name: "Next page" }).click();
  const lastPlayerRow = page
    .getByRole("checkbox", { name: "Select Guided Player 11" })
    .locator("xpath=../../..");
  await lastPlayerRow.getByRole("button", { name: "Check out" }).click();

  await expect(page.getByText("Page 1 of 1 · 10 per page")).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous page" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Next page" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: /^Select Guided Player/ })).toHaveCount(10);
});

test("Queue pagination scopes select all to the visible page and resets for search, filter, and sort", async ({
  page,
}) => {
  await openQueue(page, 21);

  await page.getByRole("button", { name: "Select all visible" }).click();
  await expect(page.getByText("10 selected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("10 selected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Select all visible" }).click();
  await expect(page.getByText("20 selected", { exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /^Select Guided Player/ })).toHaveCount(10);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("Page 3 of 3 · 10 per page")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /^Select Guided Player/ })).toHaveCount(1);
  await expect(page.getByRole("checkbox", { name: "Select Guided Player 21" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous page" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next page" })).toHaveCount(0);

  await page.getByRole("button", { name: /Resting/ }).click();
  await expect(page.getByText("Page 1 of 1 · 10 per page")).toBeVisible();
  await page.getByRole("button", { name: /Waiting/ }).click();
  await expect(page.getByText("Page 1 of 3 · 10 per page")).toBeVisible();

  await page.getByRole("button", { name: "Next page" }).click();
  await page.getByRole("textbox", { name: "Search players" }).fill("Guided Player 21");
  await expect(page.getByText("Page 1 of 1 · 10 per page")).toBeVisible();
  await page.getByRole("textbox", { name: "Search players" }).fill("");
  await expect(page.getByText("Page 1 of 3 · 10 per page")).toBeVisible();

  await page.getByRole("button", { name: "Next page" }).click();
  await page.getByRole("button", { name: /Sort by Player/ }).click();
  await expect(page.getByText("Page 1 of 3 · 10 per page")).toBeVisible();
});
