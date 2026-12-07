import { expect, test, type Page } from "@playwright/test";
import type * as Bridge from "./browser-entry";

declare global {
  interface Window {
    syncTest: typeof Bridge;
  }
}

async function bridge(page: Page) {
  await page.addScriptTag({ path: "/artifacts/browser-bridge.js" });
}

async function login(page: Page, username: string) {
  await page.goto("/");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(process.env.SYNC_TEST_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(page);
  await expect.poll(() => page.evaluate(() => window.syncTest.database.hasSnapshot())).toBe(true);
}

async function local(page: Page) {
  return page.evaluate(async () => {
    const accountId = await window.syncTest.repository.currentAccountId();
    return window.syncTest.database.readSnapshot(accountId);
  });
}

async function cloud(page: Page) {
  return page.evaluate(() => window.syncTest.api.syncSnapshot());
}

async function sync(page: Page) {
  return page.evaluate(async () =>
    window.syncTest.repository.syncAccount(
      await window.syncTest.repository.currentAccountId(),
      "manual",
    ),
  );
}

test("manual doubles split and edit a saved pair, recover a taken court offline, and sync", async ({
  page,
  context,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, "browser-" + info.project.name + "-manual-matchup");
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await page.getByRole("button", { name: "Manual", exact: true }).click();

  const addPlayer = async (team: "A" | "B", name: string) => {
    await page
      .getByText("Team " + team, { exact: true })
      .locator("xpath=../..")
      .getByRole("button", { name: "Add player", exact: true })
      .click();
    const picker = page.getByRole("dialog", { name: "Choose Team " + team + " player" });
    await picker.getByRole("button", { name: new RegExp(name) }).click();
  };
  await addPlayer("A", "Seed 1");
  await expect(page.getByRole("button", { name: "Add player", exact: true }).nth(0)).toBeVisible();
  await addPlayer("A", "Seed 3");
  await addPlayer("B", "Seed 2");
  await addPlayer("B", "Seed 4");
  await page.getByRole("button", { name: "Queue matchup", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(["uploaded", "clean"]).toContain((await sync(page)).state);

  await expect
    .poll(async () => {
      const matches = (await cloud(page)).snapshot.matches;
      return matches.some((match) => match.source === "MANUAL" && match.status === "QUEUED");
    })
    .toBe(true);
  const seeded = await local(page);
  const localQueuedMatch = seeded!.matches.find(
    (match) => match.source === "MANUAL" && match.status === "QUEUED",
  );
  expect(localQueuedMatch).toBeDefined();
  const selectedQueuePlayerIds = new Set(
    localQueuedMatch!.participants.map((participant) => participant.queuePlayerId),
  );
  const selectedPlayers = seeded!.queuePlayers.filter((player) =>
    selectedQueuePlayerIds.has(player.id),
  );
  expect(selectedPlayers.filter((player) => player.gender === "FEMALE")).toHaveLength(1);
  expect(selectedPlayers.filter((player) => player.gender === "MALE")).toHaveLength(3);
  const restingPair = selectedPlayers.filter((player) =>
    ["Seed 1", "Seed 2"].includes(player.displayName),
  );
  expect(restingPair).toHaveLength(2);
  expect(
    restingPair.every((player) => player.status === "QUEUED" && player.restStartedAt !== null),
  ).toBe(true);

  const cloudAfterQueue = (await cloud(page)).snapshot;
  const queuedMatch = cloudAfterQueue.matches.find(
    (match) => match.source === "MANUAL" && match.status === "QUEUED",
  );
  expect(queuedMatch).toBeDefined();
  expect(queuedMatch!.matchupAdvisory ?? null).toBeNull();
  const roster = cloudAfterQueue.queuePlayers;
  const replacementId = roster.find((player) => player.displayName === "Seed 5")!.id;
  const firstCourt = cloudAfterQueue.courts[0]!;
  const secondCourt = cloudAfterQueue.courts[1]!;

  await page.getByRole("button", { name: "Live", exact: true }).click();
  const queuedSelect = page.locator("#queued-court-" + queuedMatch!.id);
  const queuedCard = queuedSelect.locator("xpath=../..");
  await queuedCard.getByRole("button", { name: "Edit lineup", exact: false }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit lineup" });
  await editDialog.getByLabel("Slot 1").first().selectOption(replacementId);
  await editDialog.getByRole("button", { name: "Save lineup", exact: true }).click();
  await expect(editDialog).toHaveCount(0);
  expect(["uploaded", "clean"]).toContain((await sync(page)).state);
  await expect
    .poll(async () => {
      const match = (await cloud(page)).snapshot.matches.find(
        (item) => item.id === queuedMatch!.id,
      );
      return match?.participants.some((participant) => participant.queuePlayerId === replacementId);
    })
    .toBe(true);

  const edited = (await cloud(page)).snapshot;
  const takerA = edited.queuePlayers.find((player) => player.displayName === "Seed 7")!.id;
  const takerB = edited.queuePlayers.find((player) => player.displayName === "Seed 8")!.id;
  const taken = await page.evaluate(
    ({ teamA, teamB, courtId }) =>
      window.syncTest.api.createManualMatch("workspace", { teamA, teamB, courtId }),
    { teamA: [takerA], teamB: [takerB], courtId: firstCourt.id },
  );
  expect(taken.status).toBe("IN_PROGRESS");

  await queuedSelect.selectOption(firstCourt.id);
  await queuedSelect
    .locator("xpath=../..")
    .getByRole("button", { name: "Start match", exact: true })
    .click();
  await expect(queuedCard.getByRole("alert")).toContainText(/court.*available/i);
  await expect(queuedCard).toContainText("Seed 5");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(
    (await cloud(page)).snapshot.matches.find((match) => match.id === queuedMatch!.id)?.status,
  ).toBe("QUEUED");

  await queuedSelect.selectOption(secondCourt.id);
  await context.setOffline(true);
  await queuedSelect
    .locator("xpath=../..")
    .getByRole("button", { name: "Start match", exact: true })
    .click();
  await expect(page.getByText("Queued match started.", { exact: true })).toBeVisible();
  const offline = await local(page);
  const started = offline!.matches.find((match) => match.id === queuedMatch!.id)!;
  expect(started.status).toBe("IN_PROGRESS");
  expect(started.courtId).toBe(secondCourt.id);
  expect(started.matchupAdvisory).toBeUndefined();
  expect(
    offline!.queuePlayers
      .filter((player) =>
        started.participants.some((participant) => participant.queuePlayerId === player.id),
      )
      .every((player) => player.restStartedAt === null),
  ).toBe(true);

  await context.setOffline(false);
  expect(["uploaded", "clean"]).toContain((await sync(page)).state);
  const synced = (await cloud(page)).snapshot;
  expect(synced.matches.find((match) => match.id === queuedMatch!.id)?.status).toBe("IN_PROGRESS");
  expect(synced.matches.find((match) => match.id === queuedMatch!.id)?.courtId).toBe(
    secondCourt.id,
  );
  expect(synced.matches.find((match) => match.id === taken.id)?.courtId).toBe(firstCourt.id);
});
