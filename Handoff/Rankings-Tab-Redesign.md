# Rankings tab redesign handoff

## Status

Implementation and local verification are complete. Production deployment and the live account smoke test are pending confirmation of the frontend host: the repository root README identifies Vercel, while `frontend/README.md` and the ranking visitor edge function describe Netlify. The release sequence below assumes the requested API-first order and should use the confirmed frontend host.

## Operator flow

1. **Current queue rankings** appears first. Its header contains **Save to device** and the current leaderboard retains its expandable player details and loading, empty, and error states.
2. **Public rankings** follows the leaderboard. It contains **Publish this session** before publishing, then the current URL with **Copy link**, **Share**, **Open**, **Revoke**, and **Track** actions.
3. **Past shared sessions** and **Link tracking history** appear at the bottom, in that order. Both show five records at a time. Their pagers are independent and announce their result summaries to assistive technology.

## API and data behavior

- `GET /api/v2/workspace/public-rankings/archives?page=1` returns the signed-in Queue Master's enabled, unrevoked publications from past sessions, newest session first. Its existing response envelope contains `items` and `pagination` (`page`, `pageSize`, `total`, `totalPages`). The endpoint clamps an out-of-range page to the last page, omits ranking snapshots, and looks up tracking IDs only for the returned records.
- `GET /api/v2/workspace/public-rankings?view=current` returns only `{ current }` inside the standard response envelope, using the active workspace session. The app shell and current-link refresh use this query. Calls without `view=current` keep the existing `{ current, archives }` response.
- Queue Master tracking requests use `limit=5` and retain cursor pagination, including revoked links. Admin-issued links and individual link-visit history keep their existing page sizes.
- No Prisma schema change or database migration was added. Render's existing pre-deploy command still runs `prisma db push` and the ranking tracking setup scripts.

## Implementation map

| Area                                          | Files                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API routes and query bounds                   | [`backend/src/app.ts`](../../backend/src/app.ts)                                                                                                                                                                                                                                                             |
| MongoDB archive integration coverage          | [`backend/tests/integration/offline-sync.test.ts`](../../backend/tests/integration/offline-sync.test.ts)                                                                                                                                                                                                     |
| Rankings layout and independent archive state | [`frontend/src/app/page.tsx`](../src/app/page.tsx)                                                                                                                                                                                                                                                           |
| Tracking page-size labels and summaries       | [`frontend/src/components/ranking-tracking.tsx`](../src/components/ranking-tracking.tsx), [`frontend/src/lib/api.ts`](../src/lib/api.ts)                                                                                                                                                                     |
| Browser coverage and updated API fixtures     | [`frontend/tests/ui/ranking-tracking.spec.ts`](../tests/ui/ranking-tracking.spec.ts), [`frontend/tests/ui/responsive.spec.ts`](../tests/ui/responsive.spec.ts), [`frontend/tests/ui/history.spec.ts`](../tests/ui/history.spec.ts), [`frontend/tests/ui/guided-fixtures.ts`](../tests/ui/guided-fixtures.ts) |

## Verification evidence

- Disposable Docker MongoDB integration: 18 tests passed. The new archive test verifies 12 records in `5 / 5 / 2` order, no duplicates, owner isolation, current/disabled/revoked filtering, invalid pages, legacy response compatibility, five tracking links including a revoked link, last-page clamping after revoke, and empty history.
- Disposable Docker Playwright: archive pagination passed in Chromium, Firefox, and WebKit. Coverage checks desktop and mobile section order, five-result summaries, independent pagers, keyboard navigation, revoke focus recovery, error and retry, offline feedback and recovery, and the empty state.
- The combined archive, publish, and revoke browser run passed 21 cases across Chromium, Firefox, and WebKit.
- Frontend/backend lint, frontend/backend typecheck, and repository formatting checks passed. The Docker build emitted the existing Browserslist dynamic dependency warning from Serwist; builds completed.

## Release checklist

1. Confirm whether the frontend production target is Vercel or Netlify. The current repository guidance conflicts; do not trigger a production frontend release until that is resolved.
2. Deploy the additive Render API first and wait for its health check. No database migration is part of this feature.
3. Deploy the frontend to the confirmed host after the API is healthy.
4. On a Queue Master account with more than five past publications and tracking links, verify both histories show page 1 and page 2, each at five entries per request. Revoke one archive entry and confirm the archive pager clamps correctly while the revoked tracking link remains listed.
5. Record the deployment revisions and smoke-test result here before closing the handoff.

## Screenshots

These are rendered Chromium captures with fixture data that makes the five-record histories visible.

### Desktop

![Rankings tab on desktop](screenshots/rankings-tab-desktop.png)

### Mobile

![Rankings tab on mobile](screenshots/rankings-tab-mobile.png)
