"use client";
import { useCallback, useState } from "react";
import { useParams } from "next/navigation";
import { RankingTrackingBoundary, RankingTrackingTable } from "@/components/ranking-tracking";
import type { RankingLocationStatus } from "@/lib/api";

export default function TrackingPage() {
  const { linkId } = useParams<{ linkId: string }>();
  const [filter, setFilter] = useState<{
    scope: string;
    status: RankingLocationStatus | "";
  }>({ scope: "", status: "" });
  const clearFilter = useCallback(() => {
    setFilter({ scope: "", status: "" });
  }, []);

  return (
    <RankingTrackingBoundary onAuthInvalidated={clearFilter}>
      {(user) => (
        <RankingTrackingTable
          key={`${user.id}:${linkId}`}
          linkId={linkId}
          ownerKey={user.id}
          status={filter.scope === `${user.id}:${linkId}` ? filter.status : ""}
          onStatusChange={(status) => setFilter({ scope: `${user.id}:${linkId}`, status })}
        />
      )}
    </RankingTrackingBoundary>
  );
}
