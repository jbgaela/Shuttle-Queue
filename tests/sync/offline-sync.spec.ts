import { expect, test, type Page } from "@playwright/test";
import type * as Bridge from "./browser-entry";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

declare global {
  interface Window {
    syncTest: typeof Bridge;
    syncActivity: { active: boolean; completed: boolean };
  }
}

// Reset only the disposable server process; its production rate limits remain enabled.
test.beforeEach(async () => {
  await fault("restart");
});
test.afterEach(async () => {
  await fault("release");
});

async function fault(path: string) {
  const response = await fetch("http://127.0.0.1:4002/" + path, {
    signal: AbortSignal.timeout(30_000),
  });
  expect(response.ok).toBe(true);
}
async function bridge(page: Page) {
  await page.addScriptTag({ path: "/artifacts/browser-bridge.js" });
}
async function monitorBackgroundSync(page: Page) {
  await page.addInitScript(() => {
    window.syncActivity = { active: false, completed: false };
    window.addEventListener("shuttle-queue-sync-activity", (event) => {
      const detail = (event as CustomEvent<{ syncing: boolean }>).detail;
      window.syncActivity = {
        active: detail.syncing,
        completed: window.syncActivity.completed || !detail.syncing,
      };
    });
  });
}
async function waitForBackgroundSync(page: Page) {
  await expect
    .poll(() => page.evaluate(() => window.syncActivity.completed && !window.syncActivity.active))
    .toBe(true);
}
async function assetDownloads(reset = false) {
  const response = await fetch("http://127.0.0.1:4002/asset-count" + (reset ? "?reset=1" : ""));
  expect(response.ok).toBe(true);
  return ((await response.json()) as { count: number }).count;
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
    return {
      accountId,
      snapshot: await window.syncTest.database.readSnapshot(accountId),
      meta: await window.syncTest.database.getMeta(accountId),
      row: await window.syncTest.database.offlineDb.snapshots.get(accountId),
    };
  });
}
async function sync(page: Page) {
  return page.evaluate(async () =>
    window.syncTest.repository.syncAccount(
      await window.syncTest.repository.currentAccountId(),
      "manual",
    ),
  );
}
async function addPlayer(page: Page, name: string) {
  return page.evaluate(
    (displayName) =>
      window.syncTest.api.createPlayer({ displayName, gender: "MALE", skillLevel: "BEGINNER" }),
    name,
  );
}
async function cloud(page: Page) {
  return page.evaluate(() => window.syncTest.api.syncSnapshot());
}
async function settings(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await expect(page.getByText("Offline workspace", { exact: true })).toBeVisible();
}

test("Auto Create rotates fair mixed-gender previews online and offline without queuing a match", async ({
  page,
  context,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, `browser-${info.project.name}-auto-create`);
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  const autoCreateButton = page.getByRole("button", { name: "Auto Create", exact: true });
  await expect(autoCreateButton).toBeEnabled();

  let suggestionRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/suggestions"))
      suggestionRequests += 1;
  });
  const serverResponse = await page.evaluate(async () => {
    const csrfToken = window.sessionStorage.getItem("bq-csrf-token");
    const response = await fetch("/api/v2/suggestions", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
      },
      body: JSON.stringify({ mode: "OPEN", strategy: "AUTO_CREATE", excludeKeys: [] }),
    });
    return {
      status: response.status,
      payload: (await response.json()) as {
        data?: {
          suggestion?: {
            strategy?: string;
            explanation?: {
              generatedGenderRule?: string;
              autoCreate?: { priorityPlayerId?: string };
            };
          } | null;
        };
      },
    };
  });
  expect(serverResponse.status).toBe(200);
  expect(serverResponse.payload.data?.suggestion?.strategy).toBe("AUTO_CREATE");
  expect(
    serverResponse.payload.data?.suggestion?.explanation?.autoCreate?.priorityPlayerId,
  ).toBeTruthy();
  expect(serverResponse.payload.data?.suggestion?.explanation?.generatedGenderRule).toBeUndefined();
  expect(suggestionRequests).toBe(1);

  await autoCreateButton.click();
  const preview = page.getByTestId("auto-create-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("Priority:");
  await expect(preview).toContainText("Similar waiting times");
  await expect(page.getByRole("button", { name: "Queue matchup", exact: true })).toBeVisible();
  await expect(
    page.getByText("Confirm that the affected player accepts this matchup before starting."),
  ).toHaveCount(0);
  const readLineup = async () => {
    const matches = (await preview.innerText()).match(/Seed \d+/g) ?? [];
    return [...new Set(matches)].sort();
  };
  const firstLineup = await readLineup();
  expect(firstLineup).toHaveLength(4);
  expect(suggestionRequests).toBe(1);
  expect((await cloud(page)).snapshot.matches).toHaveLength(0);

  await context.setOffline(true);
  await autoCreateButton.click();
  await expect.poll(readLineup).not.toEqual(firstLineup);
  expect(suggestionRequests).toBe(1);
  expect((await local(page)).snapshot?.matches).toHaveLength(0);
});

test("a saved queue opens while its startup sync is held", async ({ page }, info) => {
  await monitorBackgroundSync(page);
  await login(page, `browser-${info.project.name}-startup-sync-held`);
  await waitForBackgroundSync(page);
  await fault("arm-request?mode=hold&method=GET&path=%2Fapi%2Fv2%2Fsync%2Fsnapshot");
  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await expect.poll(async () => (await fetch("http://127.0.0.1:4002/observed")).ok).toBe(true);
  await expect(page.getByRole("heading", { name: "Preparing your offline workspace" })).toHaveCount(
    0,
  );
  await fault("release");
  await bridge(page);
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);
});

test("a restored queue stays usable while background sync is held", async ({ page }, info) => {
  await monitorBackgroundSync(page);
  await login(page, `browser-${info.project.name}-resume-during-sync`);
  const scoring = page.getByRole("dialog", { name: "What score are we playing to?" });
  if (await scoring.count()) {
    await scoring.getByRole("radio", { name: "21", exact: true }).check();
    await scoring.getByRole("button", { name: "Save scoring" }).click();
  }
  await waitForBackgroundSync(page);
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await page.getByRole("button", { name: "Auto Create", exact: true }).click();
  const preview = page.getByTestId("auto-create-preview");
  await expect(preview).toBeVisible();

  await fault("arm-request?mode=hold&method=GET&path=%2Fapi%2Fv2%2Fsync%2Fsnapshot");
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect.poll(async () => (await fetch("http://127.0.0.1:4002/observed")).ok).toBe(true);
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await expect(page.getByRole("heading", { name: "Preparing your offline workspace" })).toHaveCount(
    0,
  );
  await expect(preview).toBeVisible();

  const court = (await local(page)).snapshot!.courts[0]!;
  await page.getByLabel("Court for immediate start").selectOption(court.id);
  await page.getByRole("button", { name: "Start match", exact: true }).click();
  await expect.poll(async () => (await local(page)).snapshot?.matches.length).toBe(1);
  const matchId = (await local(page)).snapshot!.matches[0]!.id;
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByRole("button", { name: "Enter final score", exact: true }).click();
  const score = page.getByRole("dialog", { name: "Record the score" });
  await score
    .getByLabel(/game 1 score$/)
    .nth(0)
    .fill("31");
  await score
    .getByLabel(/game 1 score$/)
    .nth(1)
    .fill("30");
  await score.getByRole("button", { name: "Confirm final score" }).click();
  await expect.poll(async () => (await local(page)).snapshot?.matches[0]?.status).toBe("COMPLETED");

  const saved = await local(page);
  expect(saved.snapshot?.matches.filter((match) => match.id === matchId)).toHaveLength(1);
  expect(saved.snapshot?.matches[0]?.scoreRevisions[0]?.games[0]).toMatchObject({
    teamAScore: 31,
    teamBScore: 30,
  });
  expect(saved.meta?.dirty).toBe(true);

  await fault("release");
  await expect.poll(async () => (await local(page)).meta?.dirty, { timeout: 30_000 }).toBe(false);
  const remote = (await cloud(page)).snapshot;
  expect(remote.matches.filter((match) => match.id === matchId)).toHaveLength(1);
  expect(remote.matches.find((match) => match.id === matchId)?.status).toBe("COMPLETED");
});

test("a temporary auth status failure reopens the saved queue", async ({ page }, info) => {
  await login(page, `browser-${info.project.name}-auth-refresh-outage`);
  await fault("arm-request?mode=unavailable&method=GET&path=%2Fapi%2Fv2%2Fauth%2Fme");
  await page.reload();
  await expect.poll(async () => (await fetch("http://127.0.0.1:4002/observed")).ok).toBe(true);
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await expect(page.getByRole("heading", { name: "Preparing your offline workspace" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("dialog", { name: "Sign in to continue" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
});

test("session scoring setup survives offline reload and records matching final scores", async ({
  page,
  context,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, `browser-${info.project.name}-scoring`);
  const setup = page.getByRole("dialog", { name: "What score are we playing to?" });
  await expect(setup).toBeVisible();
  await expect(setup.getByRole("radio", { name: "31", exact: true })).toBeChecked();
  await page.screenshot({ path: `/artifacts/scoring-${info.project.name}-phone.png` });
  await setup.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await expect(page.getByText("Choose scoring before creating a match.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Matchmaker" })).toHaveCount(0);
  await page.getByRole("button", { name: "Choose scoring", exact: true }).click();
  for (const target of ["15", "21", "31"]) {
    await setup.getByRole("radio", { name: target, exact: true }).check();
    await expect(setup.getByRole("radio", { name: target, exact: true })).toBeChecked();
  }
  await setup.getByRole("radio", { name: "Custom", exact: true }).check();
  for (const value of ["", "0", "100", "2.5"]) {
    await setup.getByLabel("Custom target").fill(value);
    await setup.getByRole("button", { name: "Save scoring" }).click();
    await expect(setup.getByRole("alert")).toContainText("1 to 99");
  }
  await context.setOffline(true);
  await setup.getByLabel("Custom target").fill("25");
  await setup.getByRole("button", { name: "Save scoring" }).click();
  await expect(setup).toHaveCount(0);
  await expect.poll(async () => (await local(page)).snapshot?.workspace.scoringTarget).toBe(25);
  await settings(page);
  await page.getByRole("button", { name: "Change scoring", exact: true }).click();
  await setup.getByRole("radio", { name: "21", exact: true }).check();
  await setup.getByRole("button", { name: "Save scoring" }).click();
  await expect.poll(async () => (await local(page)).snapshot?.workspace.scoringTarget).toBe(21);
  if (info.project.name === "webkit") await context.setOffline(false);
  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(page);
  await expect(setup).toHaveCount(0);
  await context.setOffline(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await page.getByRole("button", { name: "Suggest lineup", exact: true }).click();
  const court = (await local(page)).snapshot!.courts[0]!;
  await page.getByLabel("Court for immediate start").selectOption(court.id);
  await page.getByRole("button", { name: "Start match", exact: true }).click();
  await expect.poll(async () => (await local(page)).snapshot?.matches.length).toBe(1);
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await expect(page.getByText("Race to 21", { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: `/artifacts/scoring-${info.project.name}-desktop.png` });
  await page.getByRole("button", { name: "Enter final score", exact: true }).click();
  const score = page.getByRole("dialog", { name: "Record the score" });
  await score
    .getByLabel(/game 1 score$/)
    .nth(0)
    .fill("21");
  await score.getByRole("button", { name: "Confirm final score" }).click();
  await expect(score.getByRole("alert")).toContainText("both teams");
  await score
    .getByLabel(/game 1 score$/)
    .nth(1)
    .fill("20");
  await score.getByRole("button", { name: "Confirm final score" }).click();
  await expect.poll(async () => (await local(page)).snapshot?.matches[0]?.status).toBe("COMPLETED");
  await settings(page);
  await expect(page.getByText("Scoring is locked for this session.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Change scoring" })).toHaveCount(0);
  await page.getByRole("button", { name: "History", exact: true }).click();
  await expect(page.getByText("21–20", { exact: false }).first()).toBeVisible();
  await context.setOffline(false);
  expect(["uploaded", "clean"]).toContain((await sync(page)).state);
  const remote = (await cloud(page)).snapshot;
  expect(remote.workspace.scoringTarget).toBe(21);
  expect(remote.matches[0]?.scoreRevisions[0]?.games[0]?.teamAScore).toBe(21);
  await settings(page);
  await page.getByRole("button", { name: "Start fresh queue", exact: true }).click();
  const fresh = page.getByRole("dialog", { name: "Start fresh queue?" });
  await fresh.getByRole("radio", { name: "15", exact: true }).check();
  await fresh.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await local(page)).snapshot!.matches).toHaveLength(1);
  await page.getByRole("button", { name: "Start fresh queue", exact: true }).click();
  await fresh.getByRole("radio", { name: "15", exact: true }).check();
  await fresh.getByRole("button", { name: "Start fresh queue", exact: true }).click();
  await expect.poll(async () => (await local(page)).snapshot?.workspace.scoringTarget).toBe(15);
  expect((await local(page)).snapshot!.matches).toHaveLength(0);
  const resetBaseline = (await local(page)).row?.baseline;
  const resetMetadata = (await local(page)).row?.metadata;
  expect(resetBaseline).toBeDefined();
  expect(resetMetadata).toBeDefined();
  expect(resetBaseline!.workspace.startedAt).toBe(
    (await local(page)).snapshot!.workspace.startedAt,
  );
  expect(resetBaseline!.queuePlayers).toHaveLength(0);
  expect(resetBaseline!.synergyTeams).toHaveLength(0);
  expect(resetBaseline!.courts).toHaveLength(0);
  expect(resetBaseline!.matches).toHaveLength(0);
  expect(resetBaseline!.payments).toHaveLength(0);
  expect(resetBaseline!.audits).toHaveLength(0);
  expect(
    Object.keys(resetMetadata!.records).some((key) =>
      /^(queuePlayers|synergyTeams|courts|matches|payments|audits)\//.test(key),
    ),
  ).toBe(false);
  const profileIds = (await local(page)).snapshot!.players.map((player) => player.id).sort();
  await settings(page);
  const previousStartedAt = (await local(page)).snapshot!.workspace.startedAt;
  await context.setOffline(true);
  await page.getByRole("button", { name: "Start fresh queue", exact: true }).click();
  await fresh.getByRole("radio", { name: "15", exact: true }).check();
  await fresh.getByRole("button", { name: "Start fresh queue", exact: true }).click();
  await expect.poll(async () => (await local(page)).row?.sessionReset?.resetId).toBeTruthy();
  await expect
    .poll(async () => (await local(page)).snapshot!.workspace.startedAt)
    .not.toBe(previousStartedAt);
  const resetStartedAt = (await local(page)).snapshot!.workspace.startedAt;
  expect((await local(page)).row?.pendingUpload).toBeUndefined();
  expect((await local(page)).row?.sessionReset?.previousStartedAt).toBe(previousStartedAt);
  // WebKit's test browser cannot complete an offline navigation; other engines cover that path.
  if (info.project.name === "webkit") await context.setOffline(false);
  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(page);
  const reloaded = await local(page);
  expect(reloaded.snapshot!.workspace.startedAt).toBe(resetStartedAt);
  if (info.project.name !== "webkit" || reloaded.row?.sessionReset)
    expect(reloaded.row?.sessionReset?.resetId).toBeTruthy();
  await context.setOffline(false);
  await sync(page);
  const resetCloud = await cloud(page);
  expect(resetCloud.snapshot.workspace.startedAt).toBe(
    (await local(page)).snapshot!.workspace.startedAt,
  );
  expect(resetCloud.snapshot.workspace.scoringTarget).toBe(15);
  expect(resetCloud.snapshot.queuePlayers).toHaveLength(0);
  expect(resetCloud.snapshot.synergyTeams).toHaveLength(0);
  expect(resetCloud.snapshot.courts).toHaveLength(0);
  expect(resetCloud.snapshot.matches).toHaveLength(0);
  expect(resetCloud.snapshot.payments).toHaveLength(0);
  expect(resetCloud.snapshot.players.map((player) => player.id).sort()).toEqual(profileIds);
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);
  expect((await local(page)).row?.sessionReset).toBeUndefined();
  expect(
    Object.keys((await local(page)).row!.metadata!.records).some((key) =>
      /^(queuePlayers|synergyTeams|courts|matches|payments|audits)\//.test(key),
    ),
  ).toBe(false);
  await assertPersisted(page);
});
async function assertPersisted(page: Page) {
  const state = await local(page);
  const remote = (await cloud(page)).snapshot as NonNullable<typeof state.snapshot>;
  const { stdout } = await promisify(execFile)(
    "node",
    ["--import", "tsx", "tests/integration/inspect-sync.ts", state.accountId],
    { cwd: "/workspace/backend", env: process.env },
  );
  const database = JSON.parse(stdout);
  expect(database.players.map((row: { id: string }) => row.id).sort()).toEqual(
    state.snapshot!.players.map((row) => row.id).sort(),
  );
  expect(database.players.map((row: { id: string }) => row.id).sort()).toEqual(
    remote.players.map((row) => row.id).sort(),
  );
  expect(database.state.cloudRevision).toBe(state.meta!.baseCloudRevision);
  expect(database.state.schemaVersion).toBe(3);
  expect(database.receipts).toBe(database.state.cloudRevision - 1);
  expect(database.audits).toBe(remote.audits.length);
  expect(state.snapshot!.audits.length).toBe(database.audits);
  expect(database.payments.length).toBe(remote.payments.length);
  expect(database.matches.length).toBe(remote.matches.length);
  for (const row of database.payments) {
    expect(remote.payments.find((item) => item.id === row.id)).toMatchObject(row);
    expect(state.snapshot!.payments.find((item) => item.id === row.id)).toMatchObject(row);
  }
  expect(database.matches.map((row: { id: string }) => row.id).sort()).toEqual(
    state.snapshot!.matches.map((row) => row.id).sort(),
  );
  for (const row of database.queuePlayers) {
    expect(remote.queuePlayers.find((item) => item.id === row.id)).toMatchObject(row);
    expect(state.snapshot!.queuePlayers.find((item) => item.id === row.id)).toMatchObject(row);
  }
  await settings(page);
  await expect(page.getByText("Cloud confirmed", { exact: true }).first()).toBeVisible();
}

async function cachedAssets(page: Page) {
  return page.evaluate(async () => {
    const cacheName = (await caches.keys()).find((name) => name.startsWith("shuttle-precache-"));
    if (!cacheName) throw new Error("No build-specific offline UI cache was installed.");
    const cache = await caches.open(cacheName);
    const requests = await cache.keys();
    const script = requests.find((request) => new URL(request.url).pathname.endsWith(".js"));
    const stylesheet = requests.find((request) => new URL(request.url).pathname.endsWith(".css"));
    const metadata = requests.find(
      (request) => new URL(request.url).pathname === "/offline-build.json",
    );
    if (!script || !stylesheet || !metadata)
      throw new Error("The offline UI cache is missing required app assets.");
    return {
      cacheName,
      assetCount: requests.length,
      script: script.url,
      stylesheet: stylesheet.url,
      metadata: metadata.url,
    };
  });
}

test("offline match and player work remains available in history, rankings, and fees", async ({
  page,
  context,
}, info) => {
  await login(page, `browser-${info.project.name}-ui-continuity`);
  const setup = await page.evaluate(async () => {
    const accountId = await window.syncTest.repository.currentAccountId();
    const snapshot = (await window.syncTest.database.readSnapshot(accountId))!;
    const teamA =
      snapshot.synergyTeams?.[0]?.queuePlayerIds ??
      (snapshot.queuePlayers.slice(0, 2).map((player) => player.id) as [string, string]);
    const pairedPlayers = new Set(teamA);
    return {
      teamA,
      teamB: snapshot.queuePlayers
        .filter((player) => !pairedPlayers.has(player.id))
        .slice(0, 2)
        .map((player) => player.id),
      courtId: snapshot.courts[0]!.id,
    };
  });
  const queued = await page.evaluate(
    ({ teamA, teamB }) => window.syncTest.api.createManualMatch("workspace", { teamA, teamB }),
    setup,
  );
  await expect
    .poll(async () => (await cloud(page)).snapshot.matches.some((match) => match.id === queued.id))
    .toBe(true);
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);
  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(page);

  const courtSelect = page.locator(`#queued-court-${queued.id}`);
  await courtSelect.selectOption(setup.courtId);
  await page.getByRole("button", { name: "Start match", exact: true }).click();
  await expect(page.getByText("Queued match started.", { exact: true })).toBeVisible();

  await context.setOffline(true);
  await page.getByRole("button", { name: "Edit match", exact: true }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit live match" });
  await editDialog.getByRole("button", { name: "Swap teams", exact: true }).click();
  await editDialog.getByRole("button", { name: "Save live match", exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  await page.getByRole("button", { name: "Enter final score" }).click();
  const scoreDialog = page.getByRole("dialog", { name: "Record the score" });
  await scoreDialog
    .getByLabel(/game 1 score$/)
    .nth(0)
    .fill("31");
  await scoreDialog
    .getByLabel(/game 1 score$/)
    .nth(1)
    .fill("12");
  await scoreDialog.getByRole("button", { name: "Confirm final score" }).click();
  await expect(page.getByText("Result saved. Court is available again.")).toBeVisible();

  await page.getByRole("button", { name: "Players", exact: true }).click();
  await page.getByLabel("Display name").fill("Offline UI player");
  await page.getByRole("button", { name: "Create player", exact: true }).click();
  await expect(page.getByText("Offline UI player", { exact: true })).toBeVisible();
  const offline = await local(page);
  expect(offline.meta?.dirty).toBe(true);
  expect(
    offline.snapshot?.players.some((player) => player.displayName === "Offline UI player"),
  ).toBe(true);
  const offlineMatch = offline.snapshot?.matches.find((match) => match.id === queued.id);
  expect(offlineMatch?.status).toBe("COMPLETED");
  expect(
    offlineMatch?.participants
      .filter((participant) => participant.team === "A")
      .map((participant) => participant.queuePlayerId)
      .sort(),
  ).toEqual([...setup.teamB].sort());

  await context.setOffline(false);
  expect(["clean", "uploaded"]).toContain((await sync(page)).state);
  const remote = await cloud(page);
  expect(remote.snapshot.players.some((player) => player.displayName === "Offline UI player")).toBe(
    true,
  );
  expect(remote.snapshot.matches.find((match) => match.id === queued.id)?.status).toBe("COMPLETED");
  await assertPersisted(page);

  await page.getByRole("button", { name: "History", exact: true }).click();
  const historyMatch = page.getByTestId(`history-match-${queued.id}`);
  await expect(historyMatch).toBeVisible();
  await historyMatch.getByTestId("history-match-toggle").click();
  await expect(historyMatch).toContainText("31");
  await expect(historyMatch).toContainText("12");

  await page.getByRole("button", { name: "Rankings", exact: true }).click();
  await expect(page.getByTestId(`ranking-row-${setup.teamA[0]}`)).toBeVisible();

  await page.getByRole("button", { name: "Fees", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Keep fees accounted for." })).toBeVisible();
  await expect(page.getByTestId("log-payment-card")).toBeVisible();

  await page.getByRole("button", { name: "Players", exact: true }).click();
  await expect(page.getByText("Offline UI player", { exact: true })).toBeVisible();
});

test("offline visible controls correct scores, cancel matches, collect payments, and check players in and out", async ({
  page,
  context,
}, info) => {
  await login(page, `browser-${info.project.name}-ui-offline-controls`);
  const setup = await page.evaluate(async () => {
    const accountId = await window.syncTest.repository.currentAccountId();
    const snapshot = (await window.syncTest.database.readSnapshot(accountId))!;
    const queuePlayers = snapshot.queuePlayers;
    const lockedPlayerIds = new Set(snapshot.synergyTeams![0]!.queuePlayerIds);
    const unpairedPlayerIds = queuePlayers
      .filter((player) => !lockedPlayerIds.has(player.id))
      .map((player) => player.id);
    const team = (start: number): [string, string] => [
      unpairedPlayerIds[start]!,
      unpairedPlayerIds[start + 1]!,
    ];
    return {
      completedTeamA: snapshot.synergyTeams![0]!.queuePlayerIds,
      completedTeamB: team(0),
      queuedCancelTeamA: team(2),
      queuedCancelTeamB: team(4),
      playingCancelTeamA: team(6),
      playingCancelTeamB: team(8),
      courtId: snapshot.courts[0]!.id,
      paymentPlayerId: unpairedPlayerIds[9]!,
      paymentPlayerName: queuePlayers.find((player) => player.id === unpairedPlayerIds[9]!)!
        .displayName,
    };
  });
  const createManualMatch = (teamA: string[], teamB: string[]) =>
    page.evaluate(
      ({ teamA, teamB }) => window.syncTest.api.createManualMatch("workspace", { teamA, teamB }),
      { teamA, teamB },
    );
  const completedMatch = await createManualMatch(setup.completedTeamA, setup.completedTeamB);
  const queuedMatch = await createManualMatch(setup.queuedCancelTeamA, setup.queuedCancelTeamB);
  const playingMatch = await createManualMatch(setup.playingCancelTeamA, setup.playingCancelTeamB);
  await expect
    .poll(async () => {
      const remote = await cloud(page);
      return [completedMatch.id, queuedMatch.id, playingMatch.id].every((id) =>
        remote.snapshot.matches.some((match) => match.id === id),
      );
    })
    .toBe(true);
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);
  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(page);

  const completedCourtSelect = page.locator(`#queued-court-${completedMatch.id}`);
  await completedCourtSelect.selectOption(setup.courtId);
  const completedQueuedCard = completedCourtSelect.locator("xpath=../..");
  await completedQueuedCard.getByRole("button", { name: "Start match", exact: true }).click();
  await expect(page.getByText("Queued match started.", { exact: true })).toBeVisible();
  await expect
    .poll(
      async () =>
        (await cloud(page)).snapshot.matches.find((match) => match.id === completedMatch.id)
          ?.status,
    )
    .toBe("IN_PROGRESS");

  await context.setOffline(true);
  await page.getByRole("button", { name: "Enter final score", exact: true }).click();
  const scoreDialog = page.getByRole("dialog", { name: "Record the score" });
  await scoreDialog
    .getByLabel(/game 1 score$/)
    .nth(0)
    .fill("31");
  await scoreDialog
    .getByLabel(/game 1 score$/)
    .nth(1)
    .fill("12");
  await scoreDialog.getByRole("button", { name: "Confirm final score" }).click();
  await expect(
    page.getByText("Result saved. Court is available again.", { exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "History", exact: true }).click();
  const historyMatch = page.getByTestId(`history-match-${completedMatch.id}`);
  await expect(historyMatch).toBeVisible();
  await historyMatch.getByTestId("history-match-toggle").click();
  await historyMatch.getByRole("button", { name: "Edit score", exact: true }).click();
  const correctionDialog = page.getByRole("dialog", { name: "Correct the score" });
  await correctionDialog
    .getByLabel(/game 1 score$/)
    .nth(0)
    .fill("31");
  await correctionDialog
    .getByLabel(/game 1 score$/)
    .nth(1)
    .fill("17");
  await correctionDialog.getByPlaceholder("Score correction").fill("Offline visible correction");
  await correctionDialog.getByRole("button", { name: "Save score correction" }).click();
  await expect(page.getByText("Score correction saved.", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Live", exact: true }).click();
  const queuedCancelSelect = page.locator(`#queued-court-${queuedMatch.id}`);
  const queuedCancelCard = queuedCancelSelect.locator("xpath=../..");
  await expect(queuedCancelCard).toBeVisible();
  await queuedCancelCard.getByRole("button", { name: "Discard matchup", exact: true }).click();
  const queuedCancelDialog = page.getByRole("dialog", { name: "Discard this matchup?" });
  await queuedCancelDialog.getByRole("button", { name: "Discard match", exact: true }).click();
  await expect(page.getByText("Matchup discarded.", { exact: true }).last()).toBeVisible();

  const playingCancelSelect = page.locator(`#queued-court-${playingMatch.id}`);
  const playingCancelCard = playingCancelSelect.locator("xpath=../..");
  await expect(playingCancelCard).toBeVisible();
  await playingCancelSelect.selectOption(setup.courtId);
  await playingCancelCard.getByRole("button", { name: "Start match", exact: true }).click();
  await expect(page.getByText("Queued match started.", { exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: "Cancel match", exact: true }).click();
  const playingCancelDialog = page.getByRole("dialog", { name: "Discard this matchup?" });
  await playingCancelDialog.getByRole("button", { name: "Discard match", exact: true }).click();
  await expect(page.getByText("Matchup discarded.", { exact: true }).last()).toBeVisible();

  await context.setOffline(false);
  await expect.poll(async () => (await local(page)).meta?.dirty, { timeout: 20_000 }).toBe(false);
  await expect
    .poll(async () => {
      const remote = await cloud(page);
      return (
        remote.snapshot.matches.find((match) => match.id === queuedMatch.id)?.status ===
          "CANCELLED" &&
        remote.snapshot.matches.find((match) => match.id === playingMatch.id)?.status ===
          "CANCELLED"
      );
    })
    .toBe(true);

  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await page.getByRole("button", { name: "Check out", exact: true }).nth(1).click();
  await expect
    .poll(async () =>
      (await local(page)).snapshot!.queuePlayers.some((player) => player.status === "CHECKED_OUT"),
    )
    .toBe(true);
  const onlineCheckOut = (await local(page)).snapshot!.queuePlayers.find(
    (player) => player.status === "CHECKED_OUT",
  )!;
  await expect
    .poll(
      async () =>
        (await cloud(page)).snapshot.queuePlayers.find((player) => player.id === onlineCheckOut.id)
          ?.status,
    )
    .toBe("CHECKED_OUT");
  await page.getByRole("button", { name: /^Not checked in/ }).click();
  await page.getByRole("button", { name: "Check in", exact: true }).nth(1).click();
  await expect
    .poll(
      async () =>
        (await cloud(page)).snapshot.queuePlayers.find((player) => player.id === onlineCheckOut.id)
          ?.status,
    )
    .toBe("WAITING");
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);

  await context.setOffline(true);
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await page.getByRole("button", { name: /^Waiting/ }).click();
  await expect(page.getByRole("heading", { name: "Build the next matchup." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check out", exact: true }).nth(1)).toBeEnabled();
  await page.getByRole("button", { name: "Check out", exact: true }).nth(1).click();
  await expect
    .poll(async () =>
      (await local(page)).snapshot!.queuePlayers.some((player) => player.status === "CHECKED_OUT"),
    )
    .toBe(true);
  const checkedOutState = await local(page);
  const checkedOutPlayer = checkedOutState.snapshot!.queuePlayers.find(
    (player) => player.status === "CHECKED_OUT",
  )!;
  expect(checkedOutState.meta?.dirty).toBe(true);
  await page.getByRole("button", { name: /^Not checked in/ }).click();
  await expect(page.getByRole("button", { name: /^Not checked in 1$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check in", exact: true }).nth(1)).toBeEnabled();
  await page.getByRole("button", { name: "Check in", exact: true }).nth(1).click();
  await expect(page.getByRole("button", { name: /^Waiting 12$/ })).toBeVisible();
  await expect
    .poll(
      async () =>
        (await local(page)).snapshot!.queuePlayers.find(
          (player) => player.id === checkedOutPlayer.id,
        )?.status,
    )
    .toBe("WAITING");
  const checkedInState = await local(page);
  expect(
    checkedInState.snapshot!.queuePlayers.find((player) => player.id === checkedOutPlayer.id),
  ).toMatchObject({ status: "WAITING", checkedOutAt: null });
  expect(
    checkedInState.snapshot!.queuePlayers.find((player) => player.id === checkedOutPlayer.id)
      ?.checkedInAt,
  ).toBeTruthy();

  await page.getByRole("button", { name: "Fees", exact: true }).click();
  const paymentCard = page.getByTestId("log-payment-card");
  const paymentPlayer = paymentCard.getByRole("combobox", { name: "Player" });
  await paymentPlayer.click();
  await page
    .getByRole("listbox", { name: "Payable players" })
    .getByRole("option", { name: new RegExp(setup.paymentPlayerName) })
    .click();
  await paymentCard.getByRole("textbox", { name: "Amount", exact: true }).fill("12.50");
  await paymentCard.getByRole("button", { name: "Record collection", exact: true }).click();
  await expect(page.getByText("Payment recorded.", { exact: true })).toBeVisible();

  const offline = await local(page);
  expect(offline.meta?.dirty).toBe(true);
  const correctedMatch = offline.snapshot!.matches.find((match) => match.id === completedMatch.id)!;
  expect(correctedMatch.status).toBe("COMPLETED");
  expect(correctedMatch.scoreRevisions.at(-1)?.games[0]).toMatchObject({
    teamAScore: 31,
    teamBScore: 17,
  });
  expect(correctedMatch.scoreRevisions.at(-1)?.reason).toBe("Offline visible correction");
  expect(offline.snapshot!.matches.find((match) => match.id === queuedMatch.id)?.status).toBe(
    "CANCELLED",
  );
  expect(offline.snapshot!.matches.find((match) => match.id === playingMatch.id)?.status).toBe(
    "CANCELLED",
  );
  expect(offline.snapshot!.courts.find((court) => court.id === setup.courtId)?.status).toBe(
    "AVAILABLE",
  );
  expect(
    offline.snapshot!.payments.filter(
      (payment) => payment.queuePlayerId === setup.paymentPlayerId && payment.amountMinor === 1250,
    ),
  ).toHaveLength(1);

  await context.setOffline(false);
  await expect.poll(async () => (await local(page)).meta?.dirty, { timeout: 20_000 }).toBe(false);
  const remote = (await cloud(page)).snapshot as NonNullable<typeof offline.snapshot>;
  expect(
    remote.matches.find((match) => match.id === completedMatch.id)?.scoreRevisions.at(-1),
  ).toMatchObject({
    reason: "Offline visible correction",
    games: [{ teamAScore: 31, teamBScore: 17 }],
  });
  expect(remote.matches.find((match) => match.id === queuedMatch.id)?.status).toBe("CANCELLED");
  expect(remote.matches.find((match) => match.id === playingMatch.id)?.status).toBe("CANCELLED");
  expect(
    remote.payments.filter(
      (payment) => payment.queuePlayerId === setup.paymentPlayerId && payment.amountMinor === 1250,
    ),
  ).toHaveLength(1);
  expect(remote.queuePlayers.find((player) => player.id === checkedOutPlayer.id)).toMatchObject({
    status: "WAITING",
    checkedOutAt: null,
  });
  expect(
    remote.queuePlayers.find((player) => player.id === checkedOutPlayer.id)?.checkedInAt,
  ).toBeTruthy();
  await assertPersisted(page);
});

test("a held cloud request times out while visible offline edits still save", async ({
  page,
  context,
}, info) => {
  await login(page, `browser-${info.project.name}-ui-continuity`);
  await fault("arm-request?mode=hold&method=GET&path=%2Fapi%2Fv2%2Fworkspace");
  const cloudRequest = page.evaluate(async () => {
    try {
      await window.syncTest.api.cloudWorkspace();
      return { code: "UNEXPECTED_SUCCESS", message: "" };
    } catch (error) {
      return {
        code: error instanceof Error && "code" in error ? String(error.code) : "UNKNOWN",
        message: error instanceof Error ? error.message : "Request failed.",
      };
    }
  });
  await expect.poll(async () => (await fetch("http://127.0.0.1:4002/observed")).ok).toBe(true);

  await context.setOffline(true);
  await page.getByRole("button", { name: "Players", exact: true }).click();
  await page.getByLabel("Display name").fill("Saved during cloud timeout");
  await page.getByRole("button", { name: "Create player", exact: true }).click();
  await expect(page.getByText("Saved during cloud timeout", { exact: true })).toBeVisible();
  expect(await cloudRequest).toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining("local work is saved"),
  });
  expect((await local(page)).meta?.dirty).toBe(true);
});

test("the total sync deadline includes cross-tab lock waiting and preserves pending work", async ({
  page,
  context,
}, info) => {
  test.skip(info.project.name !== "chromium", "The lock deadline check uses Chromium Web Locks.");
  await login(page, "browser-chromium-sync-deadline");
  await context.setOffline(true);
  const accountId = await page.evaluate(async () => {
    const accountId = await window.syncTest.repository.currentAccountId();
    const target = window as Window & {
      __syncDeadlineRelease?: () => void;
      __syncDeadlineRestoreTimer?: () => void;
    };
    const originalSetTimeout = window.setTimeout.bind(window);
    Object.defineProperty(window, "setTimeout", {
      configurable: true,
      writable: true,
      value: (handler: TimerHandler, timeout = 0) =>
        originalSetTimeout(handler, timeout === 60_000 ? 50 : timeout),
    });
    target.__syncDeadlineRestoreTimer = () =>
      Object.defineProperty(window, "setTimeout", {
        configurable: true,
        writable: true,
        value: originalSetTimeout,
      });
    let releaseLock = () => undefined;
    let signalLockReady = () => undefined;
    const holdLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockReady = new Promise<void>((resolve) => {
      signalLockReady = resolve;
    });
    target.__syncDeadlineRelease = releaseLock;
    void navigator.locks.request(`shuttle-queue-sync:${accountId}`, async () => {
      signalLockReady();
      await holdLock;
    });
    await lockReady;
    return accountId;
  });

  try {
    await page.getByRole("button", { name: "Players", exact: true }).click();
    await page.getByLabel("Display name").fill("Pending behind sync lock");
    await page.getByRole("button", { name: "Create player", exact: true }).click();
    await expect(page.getByText("Pending behind sync lock", { exact: true })).toBeVisible();

    const timeout = await page.evaluate(async (id) => {
      const startedAt = performance.now();
      try {
        await window.syncTest.repository.syncAccount(id, "manual");
        return { code: "UNEXPECTED_SUCCESS", elapsedMs: performance.now() - startedAt };
      } catch (error) {
        return {
          code: error instanceof Error && "code" in error ? String(error.code) : "UNKNOWN",
          elapsedMs: performance.now() - startedAt,
        };
      }
    }, accountId);
    expect(timeout.code).toBe("SYNC_TIMEOUT");
    expect(timeout.elapsedMs).toBeLessThan(5_000);
    expect((await local(page)).meta?.dirty).toBe(true);
  } finally {
    await page.evaluate(() => {
      const target = window as Window & {
        __syncDeadlineRelease?: () => void;
        __syncDeadlineRestoreTimer?: () => void;
      };
      target.__syncDeadlineRelease?.();
      target.__syncDeadlineRestoreTimer?.();
      delete target.__syncDeadlineRelease;
      delete target.__syncDeadlineRestoreTimer;
    });
  }

  await context.setOffline(false);
  await sync(page);
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);
  expect(
    (await cloud(page)).snapshot.players.some(
      (player) => player.displayName === "Pending behind sync lock",
    ),
  ).toBe(true);
});

test("ten mid-session offline cycles, offline sync, reload, online sync and another sync", async ({
  page,
  context,
}, info) => {
  await login(page, `browser-${info.project.name}-cycles`);
  for (let cycle = 0; cycle < 10; cycle += 1) {
    await context.setOffline(true);
    await addPlayer(page, `Offline ${cycle}`);
    if (cycle === 0)
      await page.evaluate(async () => {
        const { api, repository, database } = window.syncTest;
        const accountId = await repository.currentAccountId();
        const snapshot = (await database.readSnapshot(accountId))!;
        const partners = snapshot.synergyTeams![0]!.queuePlayerIds;
        const ids = [
          ...partners,
          ...snapshot.queuePlayers.filter((row) => !partners.includes(row.id)).map((row) => row.id),
        ];
        const queued = await api.createManualMatch("workspace", {
          teamA: ids.slice(0, 2),
          teamB: ids.slice(2, 4),
        });
        const edited = await api.updateMatch(queued, {
          teamA: ids.slice(2, 4),
          teamB: ids.slice(0, 2),
        });
        await api.startMatch(edited.id, snapshot.courts[0]!.id);
        await api.completeMatch(edited.id, [{ teamAScore: 31, teamBScore: 12 }]);
        const completed = (await database.readSnapshot(accountId))!.matches.find(
          (row) => row.id === edited.id,
        )!;
        await api.correctMatch(
          edited.id,
          [{ teamAScore: 31, teamBScore: 16 }],
          "Docker offline correction",
          completed.version,
        );
        await api.createPayment("workspace", {
          queuePlayerId: ids[0],
          kind: "COLLECTION",
          amountMinor: 5000,
          method: "CASH",
        });
      });
    expect((await sync(page)).state).toBe("pending");
    expect((await local(page)).meta?.dirty).toBe(true);
    // WebKit emulator rejects worker navigations: https://github.com/microsoft/playwright/issues/42775
    // The real-origin outage reload scenario below runs in every engine.
    if (cycle === 0 && info.project.name !== "webkit") {
      await page.reload();
      await bridge(page);
      expect(
        (await local(page)).snapshot?.players.some((row) => row.displayName === "Offline 0"),
      ).toBe(true);
    }
    await context.setOffline(false);
    await sync(page);
    await addPlayer(page, `Online ${cycle}`);
    await sync(page);
    await page.reload();
    await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
    await bridge(page);
    const state = await local(page);
    expect(state.meta?.dirty).toBe(false);
    expect(state.snapshot?.players).toHaveLength(4 + 2 * (cycle + 1));
    expect((await cloud(page)).snapshot).toMatchObject({
      players: expect.arrayContaining(state.snapshot!.players),
    });
    await assertPersisted(page);
  }
  await settings(page);
  await expect(page.getByText("Cloud confirmed", { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: `/artifacts/${info.project.name}-sync-clean.png`, fullPage: true });
});

test("lost response after commit replays the same durable operation after reload", async ({
  page,
  context,
}, info) => {
  await login(page, `browser-${info.project.name}-replay`);
  await fault("arm?mode=drop");
  await addPlayer(page, "Committed once");
  await fault("observed");
  await context.setOffline(true);
  await expect.poll(async () => (await local(page)).meta?.lastError).toBeTruthy();
  expect((await local(page)).meta?.dirty).toBe(true);
  await fault("release");
  await context.setOffline(false);
  await page.reload();
  await bridge(page);
  await expect
    .poll(
      async () =>
        (await cloud(page)).snapshot.players.filter((row) => row.displayName === "Committed once")
          .length,
      { timeout: 20_000 },
    )
    .toBe(1);
  await expect.poll(async () => (await local(page)).meta?.dirty).toBe(false);
  await assertPersisted(page);
});

test("automatic sync drains actions saved while an upload is paused", async ({ page }, info) => {
  await login(page, `browser-${info.project.name}-inflight`);
  await addPlayer(page, "First batch");
  await expect
    .poll(async () =>
      (await cloud(page)).snapshot.players.some((row) => row.displayName === "First batch"),
    )
    .toBe(true);
  await fault("arm?mode=hold");
  await addPlayer(page, "Second batch");
  await fault("observed");
  await addPlayer(page, "Third batch");
  await fault("release");
  await expect
    .poll(
      async () => {
        const names = (await cloud(page)).snapshot.players.map((row) => row.displayName);
        return ["First batch", "Second batch", "Third batch"].every((name) => names.includes(name));
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  expect((await local(page)).meta?.dirty).toBe(false);
  await assertPersisted(page);
});

test("two independent devices preserve independent edits and review incompatible fields", async ({
  page,
  browser,
}, info) => {
  const username = `browser-${info.project.name}-conflicts`;
  await login(page, username);
  const other = await browser.newContext({
    baseURL: "http://localhost:3100",
    serviceWorkers: "allow",
  });
  const device = await other.newPage();
  try {
    await login(device, username);
    await addPlayer(page, "Device A");
    await expect
      .poll(async () =>
        (await cloud(page)).snapshot.players.some((row) => row.displayName === "Device A"),
      )
      .toBe(true);
    await addPlayer(device, "Device B");
    await expect
      .poll(async () => {
        const players = (await cloud(device)).snapshot.players;
        return (
          players.some((row) => row.displayName === "Device A") &&
          players.some((row) => row.displayName === "Device B")
        );
      })
      .toBe(true);
    await expect.poll(async () => (await local(device)).meta?.dirty).toBe(false);
    await sync(page);
    await sync(device);
    await sync(page);
    expect((await local(page)).snapshot!.players.map((row) => row.displayName)).toEqual(
      expect.arrayContaining(["Device A", "Device B"]),
    );
    await addPlayer(page, "Shared conflict target");
    await sync(page);
    await sync(device);
    const conflictTargetId = await page.evaluate(
      async () =>
        (await window.syncTest.api.players()).find(
          (player) => player.displayName === "Shared conflict target",
        )!.id,
    );
    const otherConflictTargetId = await device.evaluate(
      async () =>
        (await window.syncTest.api.players()).find(
          (player) => player.displayName === "Shared conflict target",
        )!.id,
    );
    expect(otherConflictTargetId).toBe(conflictTargetId);
    await page.context().setOffline(true);
    await page.evaluate(
      async ({ id, displayName }) => {
        const player = (await window.syncTest.api.players()).find((row) => row.id === id);
        if (!player) throw new Error("The shared conflict target is missing from this device.");
        await window.syncTest.api.updatePlayer(player, {
          displayName,
          gender: "MALE",
          skillLevel: "BEGINNER",
        });
      },
      { id: conflictTargetId, displayName: "Local name" },
    );
    await expect.poll(async () => (await local(page)).meta?.dirty).toBe(true);
    await device.evaluate(
      async ({ id, displayName }) => {
        const player = (await window.syncTest.api.players()).find((row) => row.id === id);
        if (!player) throw new Error("The shared conflict target is missing from this device.");
        await window.syncTest.api.updatePlayer(player, {
          displayName,
          gender: "MALE",
          skillLevel: "BEGINNER",
        });
      },
      { id: conflictTargetId, displayName: "Cloud name" },
    );
    await expect
      .poll(
        async () =>
          (await cloud(device)).snapshot.players.find((row) => row.id === conflictTargetId)
            ?.displayName,
      )
      .toBe("Cloud name");
    await page.context().setOffline(false);
    await expect(sync(page)).rejects.toThrow(/review/i);
    await expect.poll(async () => (await local(page)).meta?.review).toBeTruthy();
    await settings(page);
    const review = page.getByRole("region", { name: "Review sync conflicts" });
    await expect(review).toBeVisible();
    await addPlayer(device, "Added while reviewing");
    await expect
      .poll(async () =>
        (await cloud(device)).snapshot.players.some(
          (row) => row.displayName === "Added while reviewing",
        ),
      )
      .toBe(true);
    for (const select of await review.getByRole("combobox").all())
      await select.selectOption("local");
    await review.getByRole("button", { name: "Apply choices and sync" }).click();
    await expect(review).toHaveCount(0);
    expect((await local(page)).meta?.dirty).toBe(true);
    await expect(sync(page)).rejects.toThrow(/review/i);
    await expect(review).toBeVisible();
    for (const select of await review.getByRole("combobox").all())
      await select.selectOption("local");
    await review.getByRole("button", { name: "Apply choices and sync" }).click();
    await expect(review).toHaveCount(0);
    expect((await local(page)).meta?.dirty).toBe(false);
    await assertPersisted(page);
    await sync(device);
    await page.context().setOffline(true);
    await addPlayer(page, "Same name");
    await addPlayer(device, "Same name");
    await expect
      .poll(
        async () =>
          (await cloud(device)).snapshot.players.filter((row) => row.displayName === "Same name")
            .length,
      )
      .toBe(1);
    await page.context().setOffline(false);
    await expect(sync(page)).rejects.toThrow(/review/i);
    const identity = page.getByRole("region", { name: "Review sync conflicts" });
    await expect(identity).toBeVisible();
    await identity.getByRole("combobox").selectOption("rename");
    await identity.getByLabel("New name").fill("Renamed local player");
    await identity.getByRole("button", { name: "Apply choices and sync" }).click();
    await expect(identity).toHaveCount(0);
    await assertPersisted(page);
    await sync(device);
    await page.context().setOffline(true);
    await addPlayer(page, "Reuse name");
    await addPlayer(device, "Reuse name");
    await expect
      .poll(
        async () =>
          (await cloud(device)).snapshot.players.filter((row) => row.displayName === "Reuse name")
            .length,
      )
      .toBe(1);
    await page.context().setOffline(false);
    await expect(sync(page)).rejects.toThrow(/review/i);
    await expect(identity).toBeVisible();
    await identity.getByRole("combobox").selectOption("cloud");
    await identity.getByRole("button", { name: "Apply choices and sync" }).click();
    await expect(identity).toHaveCount(0);
    expect(
      (await local(page)).snapshot!.players.filter((row) => row.displayName === "Reuse name"),
    ).toHaveLength(1);
    await assertPersisted(page);
    await page.screenshot({
      path: `/artifacts/${info.project.name}-conflict-resolved.png`,
      fullPage: true,
    });

    await sync(device);
    const previousStartedAt = (await local(page)).snapshot!.workspace.startedAt;
    await page.getByRole("button", { name: "Start fresh queue", exact: true }).click();
    const resetDialog = page.getByRole("dialog", { name: "Start fresh queue?" });
    await resetDialog.getByRole("radio", { name: "15", exact: true }).check();
    await resetDialog.getByRole("button", { name: "Start fresh queue", exact: true }).click();
    await expect
      .poll(async () => (await local(page)).snapshot!.workspace.startedAt)
      .not.toBe(previousStartedAt);
    const resetStartedAt = (await local(page)).snapshot!.workspace.startedAt;
    await expect
      .poll(async () => (await cloud(page)).snapshot.workspace.startedAt)
      .toBe(resetStartedAt);
    await addPlayer(device, "Cloud profile after reset");
    await expect.poll(async () => (await local(device)).meta?.dirty).toBe(false);
    expect((await local(device)).snapshot!.workspace.startedAt).toBe(resetStartedAt);
    expect((await local(device)).snapshot!.players.map((row) => row.displayName)).toContain(
      "Cloud profile after reset",
    );
    const resetCloud = await cloud(device);
    expect(resetCloud.snapshot.workspace.startedAt).toBe(resetStartedAt);
    expect(resetCloud.snapshot.queuePlayers).toHaveLength(0);
    expect(resetCloud.snapshot.matches).toHaveLength(0);
    expect(resetCloud.snapshot.players.map((row) => row.displayName)).toContain(
      "Cloud profile after reset",
    );
    await assertPersisted(device);
  } finally {
    await other.close();
  }
});

test("two tabs, reconnect and manual sync cannot lose or duplicate work", async ({
  page,
  context,
}, info) => {
  await login(page, `browser-${info.project.name}-tabs`);
  const tab = await context.newPage();
  await tab.goto("/");
  await bridge(tab);
  await context.setOffline(true);
  await addPlayer(page, "Across tabs");
  await context.setOffline(false);
  await Promise.all([sync(page), sync(tab), sync(page)]);
  expect((await local(page)).meta?.dirty).toBe(false);
  const snapshot = (await cloud(page)).snapshot as NonNullable<
    Awaited<ReturnType<typeof local>>["snapshot"]
  >;
  expect(snapshot.players.filter((row) => row.displayName === "Across tabs")).toHaveLength(1);
  await assertPersisted(page);
});

test("retained legacy snapshot without baseline survives reload and upgrades", async ({
  page,
}, info) => {
  await login(page, `browser-${info.project.name}-legacy`);
  await addPlayer(page, "Legacy pending");
  await page.evaluate(async () => {
    const accountId = await window.syncTest.repository.currentAccountId();
    await window.syncTest.database.offlineDb.snapshots.update(accountId, {
      baseline: undefined,
      pendingUpload: undefined,
    });
  });
  await page.reload();
  await bridge(page);
  await sync(page);
  expect(
    (await local(page)).snapshot!.players.some((row) => row.displayName === "Legacy pending"),
  ).toBe(true);
  expect((await local(page)).meta?.dirty).toBe(false);
  await assertPersisted(page);
});

test("backend failure retains the durable batch and retries after service recovery", async ({
  page,
}, info) => {
  await login(page, `browser-${info.project.name}-failure`);
  await addPlayer(page, "Recoverable");
  await fault("arm?mode=unavailable");
  await expect(sync(page)).rejects.toThrow(/outage/);
  expect((await local(page)).meta?.dirty).toBe(true);
  await fault("release");
  await sync(page);
  expect((await local(page)).meta?.dirty).toBe(false);
  await assertPersisted(page);
});

test("expired authentication preserves pending work through sign-in", async ({
  page,
  context,
}, info) => {
  const username = `browser-${info.project.name}-session`;
  await login(page, username);
  await addPlayer(page, "Pending through reauthentication");
  await context.clearCookies();
  await expect(sync(page)).rejects.toThrow();
  expect((await local(page)).meta?.dirty).toBe(true);
  await login(page, username);
  await sync(page);
  expect(
    (await local(page)).snapshot!.players.some(
      (row) => row.displayName === "Pending through reauthentication",
    ),
  ).toBe(true);
  await assertPersisted(page);
});

test("cached workspace reload survives a real origin socket outage", async ({ page }, info) => {
  await login(page, `browser-${info.project.name}-reload`);
  await addPlayer(page, "Pending during origin outage");
  await fault("origin-offline");
  await page.reload();
  await bridge(page);
  await expect(page.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
  expect(
    (await local(page)).snapshot!.players.some(
      (row) => row.displayName === "Pending during origin outage",
    ),
  ).toBe(true);
  await expect(sync(page)).rejects.toThrow();
  expect((await local(page)).meta?.dirty).toBe(true);
  await fault("origin-online");
  await sync(page);
  await assertPersisted(page);
});

test("first and repeat login enter only after real UI and account storage checks", async ({
  page,
}, info) => {
  await assetDownloads(true);
  const firstStarted = Date.now();
  await login(page, "browser-" + info.project.name + "-readiness");
  const firstLoginMs = Date.now() - firstStarted;
  const firstAssetDownloads = await assetDownloads(true);
  const first = await cachedAssets(page);
  const metadata = await page.evaluate(async ({ cacheName, metadata }) => {
    return (await (await caches.open(cacheName)).match(metadata))!.json();
  }, first);
  expect(metadata.buildId).toBe(
    await page.getByTestId("offline-workspace-ready").getAttribute("data-build-id"),
  );
  const cachedScript = await page.evaluate(async (assetUrl) => {
    const cache = await caches.open(
      (await caches.keys()).find((name) => name.startsWith("shuttle-precache-"))!,
    );
    return Boolean(await cache.match(assetUrl));
  }, first.script);
  expect(cachedScript).toBe(true);

  const repeatStarted = Date.now();
  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  const repeatOpeningMs = Date.now() - repeatStarted;
  const repeatAssetDownloads = await assetDownloads();
  await expect(page.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
  expect(await cachedAssets(page)).toMatchObject({ cacheName: first.cacheName });
  expect(repeatAssetDownloads).toBe(0);
  info.annotations.push({
    type: "offline-preparation-metrics",
    description: JSON.stringify({
      firstLoginMs,
      repeatOpeningMs,
      cachedAssets: first.assetCount,
      firstAssetDownloads,
      repeatAssetDownloads,
    }),
  });
});

test("missing scripts and invalid cached responses are repaired before entry", async ({
  page,
}, info) => {
  await login(page, "browser-" + info.project.name + "-cache-repair");
  const assets = await cachedAssets(page);
  await page.evaluate(async ({ cacheName, script, stylesheet }) => {
    const cache = await caches.open(cacheName);
    await cache.put(
      script,
      new Response("<html>wrong content</html>", { headers: { "content-type": "text/html" } }),
    );
    await cache.delete(stylesheet);
  }, assets);

  await page.reload();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  const repaired = await page.evaluate(async ({ cacheName, script, stylesheet }) => {
    const cache = await caches.open(cacheName);
    const js = await cache.match(script);
    const css = await cache.match(stylesheet);
    return {
      scriptType: js?.headers.get("content-type"),
      cssType: css?.headers.get("content-type"),
    };
  }, assets);
  expect(repaired.scriptType).toContain("javascript");
  expect(repaired.cssType).toContain("text/css");
});

for (const mode of ["html", "404", "drop"] as const) {
  test(`a ${mode} response for a missing app file is rejected and retry succeeds`, async ({
    page,
  }, info) => {
    await login(page, "browser-" + info.project.name + "-asset-html-response");
    const assets = await cachedAssets(page);
    await page.evaluate(async ({ cacheName, metadata }) => {
      await (await caches.open(cacheName)).delete(metadata);
    }, assets);
    await fault(`asset-arm?mode=${mode}&persistent=1&path=%2Foffline-build.json`);
    await page.reload();
    await expect(page.locator("p[role='alert']")).toContainText(
      mode === "drop"
        ? /Some app files could not be downloaded|offline app worker did not respond/
        : "Some app files could not be downloaded",
    );
    await expect(page.getByTestId("offline-workspace-ready")).toHaveCount(0);
    await expect
      .poll(async () => {
        const response = await fetch("http://127.0.0.1:4002/asset-observed");
        return response.ok;
      })
      .toBe(true);
    await fault("asset-release");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  });
}

test("an unsupported browser gets an actionable diagnostic before workspace entry", async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: undefined });
  });
  await page.goto("/");
  await page.getByLabel("Username").fill(`browser-${info.project.name}-readiness`);
  await page.getByLabel("Password", { exact: true }).fill(process.env.SYNC_TEST_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("p[role='alert']")).toContainText(
    "does not support offline app installation",
  );
  await expect(page.getByTestId("offline-workspace-ready")).toHaveCount(0);
  await page.screenshot({ path: `/artifacts/${info.project.name}-unsupported-preparation.png` });
});

test("a missing app file blocks offline entry and retry repairs it after reconnect", async ({
  page,
}, info) => {
  await login(page, "browser-" + info.project.name + "-missing-offline-file");
  const assets = await cachedAssets(page);
  await page.evaluate(async ({ cacheName, script }) => {
    await (await caches.open(cacheName)).delete(script);
  }, assets);
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false }),
  );
  await fault("origin-offline");
  await page.reload();
  await expect(page.locator("p[role='alert']")).toContainText("Some app files are missing");
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);

  await fault("origin-online");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
  );
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  const repaired = await page.evaluate(
    async ({ cacheName, script }) =>
      (await (await caches.open(cacheName)).match(script))?.headers.get("content-type") ?? null,
    assets,
  );
  expect(repaired).toContain("javascript");
});

test("storage persistence denial warns without blocking a verified workspace", async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: {
        persisted: async () => false,
        persist: async () => false,
      },
    });
  });
  await login(page, `browser-${info.project.name}-readiness`);
  expect(await page.evaluate(() => navigator.storage.persisted())).toBe(false);
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await expect(
    page.getByText("Offline data is saved, but this browser may clear stored files later.", {
      exact: true,
    }),
  ).toBeVisible();
});

test("missing account data offline blocks entry while preserving the retained profile", async ({
  page,
}, info) => {
  await login(page, "browser-" + info.project.name + "-missing-account-data");
  const accountId = (await local(page)).accountId;
  await page.evaluate(async (id) => {
    await window.syncTest.database.offlineDb.snapshots.delete(id);
  }, accountId);
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false }),
  );
  await fault("origin-offline");
  await page.reload();
  await expect(page.locator("p[role='alert']")).toContainText("no saved offline queue");
  await expect(page.getByRole("heading", { name: "Badminton Queueing System" })).toHaveCount(0);

  await fault("origin-online");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
  );
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(page);
  await expect(
    page.evaluate((id) => window.syncTest.database.hasSnapshot(id), accountId),
  ).resolves.toBe(true);
});

test("an account change in another tab invalidates readiness and preserves old account data", async ({
  page,
  context,
}, info) => {
  await login(page, "browser-" + info.project.name + "-account-a");
  const accountA = await local(page);
  await addPlayer(page, "Preserved for account A");
  const otherTab = await context.newPage();
  await otherTab.goto("/");
  await expect(otherTab.getByTestId("offline-workspace-ready")).toBeAttached();
  await bridge(otherTab);
  await otherTab.evaluate(() =>
    window.syncTest.database.saveProfile({
      accountId: "test-account-b",
      username: "account-b",
      role: "QUEUE_MASTER",
      updatedAt: new Date().toISOString(),
    }),
  );
  await expect(page.locator("p[role='alert']")).toContainText("account changed in another tab");
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(
    page.evaluate((id) => window.syncTest.database.readSnapshot(id), accountA.accountId),
  ).resolves.toBeTruthy();
});

test("an IndexedDB write failure keeps the workspace closed and can be retried", async ({
  page,
}, info) => {
  await login(page, "browser-" + info.project.name + "-idb-write-failure");
  await page.addInitScript(() => {
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (
        sessionStorage.getItem("shuttle-test-fail-readiness-write") === "1" &&
        value &&
        typeof value === "object" &&
        "readinessProbe" in value
      )
        throw new DOMException("Simulated quota limit", "QuotaExceededError");
      return originalPut.call(this, value, key);
    };
  });
  await page.evaluate(() => sessionStorage.setItem("shuttle-test-fail-readiness-write", "1"));
  await page.reload();
  await expect(page.locator("p[role='alert']")).toContainText("Simulated quota limit");
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  await page.evaluate(() => sessionStorage.removeItem("shuttle-test-fail-readiness-write"));
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("offline-workspace-ready")).toBeAttached();
});

test("an interrupted build install preserves A and applies B at the next safe opening", async ({
  page,
  context,
}, info) => {
  await login(page, "browser-" + info.project.name + "-version-update");
  const buildA = await page.getByTestId("offline-workspace-ready").getAttribute("data-build-id");
  const cachedA = await cachedAssets(page);
  await addPlayer(page, "Kept in the old active session");
  await fault("ui-build?build=b");
  const buildBAsset = await page.evaluate(async () => {
    const response = await fetch("/serwist/sw.js", { cache: "no-store" });
    const script = await response.text();
    const asset = script.match(/url:"([^"]*\/app\/page-[^"]+\.js)"/)?.[1];
    if (!response.ok || !asset) throw new Error("Could not inspect the new offline app manifest.");
    return asset;
  });
  await fault("asset-arm?mode=hold&path=" + encodeURIComponent(buildBAsset));
  const updatedTab = await context.newPage();
  await updatedTab.goto("/");
  await expect(updatedTab.getByTestId("offline-workspace-ready")).toBeAttached();
  await expect(updatedTab.getByTestId("offline-workspace-ready")).toHaveAttribute(
    "data-build-id",
    buildA!,
  );
  await expect(page.getByRole("button", { name: "Settings", exact: true }).first()).toBeVisible();
  await fault("asset-observed");
  await expect
    .poll(() =>
      updatedTab.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration("/");
        return registration?.installing?.state ?? "";
      }),
    )
    .toBe("installing");
  await expect
    .poll(() => page.evaluate((cacheName) => caches.has(cacheName), cachedA.cacheName))
    .toBe(true);
  await fault("asset-release");
  await expect
    .poll(() =>
      updatedTab.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration("/");
        return Boolean(registration?.waiting);
      }),
    )
    .toBe(true);
  await page.close();
  await updatedTab.reload();
  await expect
    .poll(async () => {
      const ready = updatedTab.getByTestId("offline-workspace-ready");
      const buildId = await ready.getAttribute("data-build-id").catch(() => null);
      return buildId && buildId !== buildA ? buildId : "pending";
    })
    .not.toBe("pending");
  await expect(updatedTab.getByTestId("offline-workspace-ready")).toBeAttached();
  await expect(
    updatedTab.getByRole("button", { name: "Settings", exact: true }).first(),
  ).toBeVisible();
  await bridge(updatedTab);
  expect(
    (await local(updatedTab)).snapshot!.players.some(
      (player) => player.displayName === "Kept in the old active session",
    ),
  ).toBe(true);
  await expect
    .poll(() => updatedTab.evaluate((cacheName) => caches.has(cacheName), cachedA.cacheName))
    .toBe(false);
});
