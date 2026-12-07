import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type * as Bridge from "./browser-entry";

async function loadIdleTestDependencies() {
  const [{ sweepIdleQueueSessions }, { prisma }] = await Promise.all([
    import("../../../backend/dist/src/app.js"),
    import("../../../backend/dist/src/lib/db.js"),
  ]);
  return { sweepIdleQueueSessions, prisma };
}

declare global {
  interface Window {
    syncTest: typeof Bridge;
    rankingSnapshotReads: number;
  }
}

test("Queue Master ranking reads stop after sync observes automatic session ending", async ({
  page,
}, info) => {
  const { sweepIdleQueueSessions, prisma } = await loadIdleTestDependencies();
  await page.addInitScript(() => {
    window.rankingSnapshotReads = 0;
    const objectStore = IDBObjectStore.prototype as any;
    const get = objectStore.get;
    objectStore.get = function (...args: any[]) {
      if (this.name === "snapshots") window.rankingSnapshotReads += 1;
      return get.apply(this, args);
    };
  });
  const username = `browser-${info.project.name}-idle-rankings`;
  await page.goto("/");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(process.env.SYNC_TEST_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await page.addScriptTag({ path: "/artifacts/browser-bridge.js" });

  const accountId = await page.evaluate(() => window.syncTest.repository.currentAccountId());
  await page.evaluate(() => (window.rankingSnapshotReads = 0));
  const rankingReads = () => page.evaluate(() => window.rankingSnapshotReads);
  await page.getByRole("button", { name: "Rankings", exact: true }).click();
  await expect(page.getByText("Current queue rankings")).toBeVisible();
  await expect.poll(rankingReads).toBeGreaterThan(0);
  await expect.poll(rankingReads, { timeout: 12_000 }).toBeGreaterThan(1);

  const now = new Date();
  await prisma.queueWorkspace.update({
    where: { queueMasterId: accountId },
    data: { lastQueueActivityAt: new Date(now.getTime() - 2 * 60 * 60_000 - 1) },
  });
  expect(await sweepIdleQueueSessions(now, true)).toBe(1);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(
    page.getByText("This session ended automatically after two hours without queue activity."),
  ).toBeVisible({ timeout: 15_000 });

  const readsAfterEnd = await rankingReads();
  await page.waitForTimeout(9_000);
  expect(await rankingReads()).toBe(readsAfterEnd);
});

async function allowSharedRankingLocation(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: async () => ({ state: "granted", addEventListener() {}, removeEventListener() {} }),
      },
    });
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition(success: PositionCallback) {
          success({
            coords: {
              latitude: 14.5995,
              longitude: 120.9842,
              accuracy: 10,
              altitude: null,
              altitudeAccuracy: null,
              heading: null,
              speed: null,
            },
            timestamp: Date.now(),
          } as GeolocationPosition);
        },
      },
    });
  });
}

test("shared rankings and expanded history stop polling against the real API after session end", async ({
  page,
}, info) => {
  const { sweepIdleQueueSessions, prisma } = await loadIdleTestDependencies();
  const username = `browser-${info.project.name}-idle-public`;
  const account = await prisma.queueMaster.findUniqueOrThrow({
    where: { normalizedUsername: username },
  });
  const workspace = await prisma.queueWorkspace.findUniqueOrThrow({
    where: { queueMasterId: account.id },
  });
  const publication = await prisma.publicRankingPublication.findFirstOrThrow({
    where: { queueMasterId: account.id, sessionStartedAt: workspace.startedAt },
  });
  const players = await prisma.queuePlayer.findMany({
    where: { queueMasterId: account.id },
    orderBy: { id: "asc" },
    take: 2,
  });
  expect(players).toHaveLength(2);
  const matchId = randomUUID();
  const revisionId = randomUUID();
  const completedAt = new Date(Date.now() - 60_000);
  await prisma.match.create({
    data: {
      id: matchId,
      queueMasterId: account.id,
      status: "COMPLETED",
      source: "MANUAL",
      pointsToWin: 31,
      winBy: 1,
      scoreCap: 31,
      bestOf: 1,
      queuedAt: new Date(completedAt.getTime() - 120_000),
      startedAt: new Date(completedAt.getTime() - 60_000),
      completedAt,
      winnerTeam: "A",
      currentRevisionId: revisionId,
    },
  });
  await prisma.matchParticipant.createMany({
    data: players.map((player, index) => ({
      matchId,
      queuePlayerId: player.id,
      team: index === 0 ? "A" : "B",
      teamSlot: 1,
    })),
  });
  await prisma.matchScoreRevision.create({
    data: {
      id: revisionId,
      matchId,
      revisionNumber: 1,
      winnerTeam: "A",
      reason: "Playwright polling fixture",
      createdByQueueMasterId: account.id,
      games: {
        create: {
          id: randomUUID(),
          gameNumber: 1,
          teamAScore: 31,
          teamBScore: 18,
          winnerTeam: "A",
        },
      },
    },
  });
  await prisma.queuePlayer.update({
    where: { id: players[0]!.id },
    data: { matchesPlayed: 1, wins: 1, pointsFor: 31, pointsAgainst: 18 },
  });
  await prisma.queuePlayer.update({
    where: { id: players[1]!.id },
    data: { matchesPlayed: 1, losses: 1, pointsFor: 18, pointsAgainst: 31 },
  });

  await allowSharedRankingLocation(page);
  let rankingsRequests = 0;
  let historyRequests = 0;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.includes(`/public/rankings/${publication.publicToken}`)) return;
    if (path.endsWith("/history")) historyRequests += 1;
    else if (path.endsWith(`/public/rankings/${publication.publicToken}`)) rankingsRequests += 1;
  });

  await page.goto(`/rankings/shared/${publication.publicToken}`);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "LineDrive Afternoon Queue" })).toBeVisible();
  await page
    .getByRole("button", { name: /1 games/ })
    .first()
    .click();
  await expect.poll(() => historyRequests).toBe(1);
  await expect(page.getByText(/Game 1: 31-18/)).toBeVisible();
  await expect.poll(() => rankingsRequests, { timeout: 12_000 }).toBeGreaterThan(1);
  await expect.poll(() => historyRequests, { timeout: 12_000 }).toBeGreaterThan(1);

  const now = new Date();
  await prisma.queueWorkspace.update({
    where: { queueMasterId: account.id },
    data: { lastQueueActivityAt: new Date(now.getTime() - 2 * 60 * 60_000 - 1) },
  });
  expect(await sweepIdleQueueSessions(now, true)).toBe(1);
  await expect(page.getByText("Final", { exact: true })).toBeVisible({ timeout: 15_000 });

  await page.waitForTimeout(1_000);
  const requestCountsAfterFinal = { rankingsRequests, historyRequests };
  await page.waitForTimeout(9_000);
  expect(rankingsRequests).toBe(requestCountsAfterFinal.rankingsRequests);
  expect(historyRequests).toBe(requestCountsAfterFinal.historyRequests);

  const beforeReopen = rankingsRequests;
  await page.reload();
  await expect(page.getByText("Final", { exact: true })).toBeVisible();
  await expect.poll(() => rankingsRequests).toBe(beforeReopen + 1);
  const historyBeforeFinalOpen = historyRequests;
  await page
    .getByRole("button", { name: /1 games/ })
    .first()
    .click();
  await expect.poll(() => historyRequests).toBe(historyBeforeFinalOpen + 1);
  await expect(page.getByText(/Game 1: 31-18/)).toBeVisible();
  const requestsAfterReopen = { rankingsRequests, historyRequests };
  await page.waitForTimeout(9_000);
  expect(rankingsRequests).toBe(requestsAfterReopen.rankingsRequests);
  expect(historyRequests).toBe(requestsAfterReopen.historyRequests);
});
