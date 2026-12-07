"use client";

import { useState } from "react";
import { SESSION_RESET_CONFLICT_KEY } from "@/lib/offline/domain-compat";
import type { SyncChoices, SyncConflict } from "@/lib/offline/domain-compat";
import { resolveSyncConflicts } from "@/lib/offline/repository";
import { Button, Input, Select } from "./ui";

function recoverySummary(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const match = value as {
    id?: string;
    participants?: Array<{
      displayName?: string;
      queuePlayerId?: string;
      team?: string;
      teamSlot?: number;
    }>;
    scoreRevisions?: Array<{
      id?: string;
      games?: Array<{ teamAScore?: number; teamBScore?: number }>;
    }>;
    currentRevisionId?: string | null;
  };
  if (!Array.isArray(match.participants)) return null;
  const revision =
    match.scoreRevisions?.find((item) => item.id === match.currentRevisionId) ??
    match.scoreRevisions?.[match.scoreRevisions.length - 1];
  const playerName = (player: { displayName?: string; queuePlayerId?: string }) =>
    player.displayName ?? player.queuePlayerId ?? "Unknown player";
  return {
    matchId: match.id ?? "Match",
    teamA: match.participants
      .filter((player) => player.team === "A")
      .sort((left, right) => (left.teamSlot ?? 0) - (right.teamSlot ?? 0))
      .map(playerName),
    teamB: match.participants
      .filter((player) => player.team === "B")
      .sort((left, right) => (left.teamSlot ?? 0) - (right.teamSlot ?? 0))
      .map(playerName),
    games: revision?.games?.map((game) => `${game.teamAScore}–${game.teamBScore}`).join(", "),
  };
}

export function SyncConflictReview({
  accountId,
  conflicts,
  onComplete,
}: {
  accountId: string;
  conflicts: SyncConflict[];
  onComplete: () => Promise<void>;
}) {
  const [choices, setChoices] = useState<SyncChoices>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = conflicts.every(
    (item) =>
      choices[item.key] &&
      (choices[item.key]?.choice !== "rename" || choices[item.key]?.name?.trim()),
  );
  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      await resolveSyncConflicts(accountId, choices);
      await onComplete();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "The reviewed changes could not be synced.",
      );
      await onComplete();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      aria-label="Review sync conflicts"
      className="mt-5 space-y-4 rounded-2xl border border-[var(--line)] p-4"
    >
      <h4 className="font-semibold">Review changes before syncing</h4>
      <p className="text-sm text-[var(--muted)]">
        Your pending work is saved. Choose how to resolve each difference. Other pending changes
        will be kept.
      </p>
      {conflicts.map((item, index) => (
        <fieldset key={item.key} disabled={busy} className="space-y-2 rounded-xl bg-[#f7faf8] p-3">
          <legend className="text-sm font-semibold">
            {item.collection} ·{" "}
            {item.key === SESSION_RESET_CONFLICT_KEY
              ? "current session changed in the cloud"
              : item.field === "$scoring"
                ? "different scoring target"
                : item.field === "$record"
                  ? "record changed"
                  : item.field}
          </legend>
          <div className="grid gap-2 text-xs sm:grid-cols-2">
            <details>
              <summary>This device</summary>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">
                {JSON.stringify(item.local, null, 2)}
              </pre>
            </details>
            <details>
              <summary>Cloud</summary>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">
                {JSON.stringify(item.cloud, null, 2)}
              </pre>
            </details>
          </div>
          {item.scoreRecovery && (
            <div className="rounded-lg border border-[#d6e8df] bg-white p-3 text-sm">
              <p className="font-semibold">Offline match score</p>
              {recoverySummary(item.local) && (
                <>
                  <p className="mt-1 font-mono text-xs">{recoverySummary(item.local)!.matchId}</p>
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    <p>
                      <span className="font-semibold">Team A:</span>{" "}
                      {recoverySummary(item.local)!.teamA.join(" & ") || "—"}
                    </p>
                    <p>
                      <span className="font-semibold">Team B:</span>{" "}
                      {recoverySummary(item.local)!.teamB.join(" & ") || "—"}
                    </p>
                  </div>
                  <p className="mt-1 font-mono">
                    {recoverySummary(item.local)!.games ?? "No complete game scores saved"}
                  </p>
                </>
              )}
              <p className="mt-2 text-[var(--muted)]">{item.scoreRecovery.reason}</p>
            </div>
          )}
          <label className="block text-sm">
            Resolution {index + 1}
            <Select
              value={choices[item.key]?.choice ?? ""}
              onChange={(event) =>
                setChoices({
                  ...choices,
                  [item.key]: {
                    choice: event.target.value as "local" | "cloud" | "rename" | "recover-score",
                  },
                })
              }
            >
              <option value="" disabled>
                Choose a resolution
              </option>
              {item.key === SESSION_RESET_CONFLICT_KEY ? (
                <>
                  <option value="local">Start this device’s fresh session</option>
                  <option value="cloud">Keep the cloud session and discard this reset</option>
                </>
              ) : item.field === "$scoring" ? (
                <option value="cloud">Discard this incompatible match; keep other changes</option>
              ) : item.kind === "identity" ? (
                <>
                  <option value="cloud">Use the existing cloud identity</option>
                  {["players", "courts"].includes(item.collection) && (
                    <option value="rename">Keep both and rename this device’s record</option>
                  )}
                </>
              ) : (
                <>
                  {item.scoreRecovery ? (
                    item.scoreRecovery.available && (
                      <option value="recover-score">Recover score into final rankings</option>
                    )
                  ) : (
                    <option value="local">Keep this device’s change</option>
                  )}
                  <option value="cloud">Keep the cloud change</option>
                </>
              )}
            </Select>
          </label>
          {choices[item.key]?.choice === "rename" && (
            <label className="block text-sm">
              New name
              <Input
                maxLength={item.collection === "players" ? 80 : 60}
                value={choices[item.key]?.name ?? ""}
                onChange={(event) =>
                  setChoices({
                    ...choices,
                    [item.key]: { choice: "rename", name: event.target.value },
                  })
                }
              />
            </label>
          )}
        </fieldset>
      ))}
      {error && (
        <p role="alert" className="text-sm text-[#8d4824]">
          {error}
        </p>
      )}
      <Button disabled={busy || !ready} onClick={() => void apply()}>
        {busy ? "Applying choices…" : "Apply choices and sync"}
      </Button>
    </section>
  );
}
