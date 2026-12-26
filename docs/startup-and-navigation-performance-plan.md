# Startup and navigation performance plan

Phases 1, 2, 4 and 5 are implemented. Phase 3 covers core, Stash and Health.
The module changes require separate releases. Phase 6 is built as finished records (see below).

Date: 2026-12-13.

This plan follows [sync-and-history-performance-plan.md](sync-and-history-performance-plan.md). That plan made
ingestion, saving, queue draining and history fast. This one targets what a person waits for every day: opening the
app, moving between pages, and seeing a change from another device. It came from a static review of
`packages/runtime`; every expected gain is reasoning about the code.

## Goal

A previously initialised device opens to its local data without waiting on the network or on schema work it already
did. Pages show what is visible first. A remote change refreshes only the page data it touched. Targets for a
representative phone, to check after release, not commitments:

| Moment | Target |
| --- | ---: |
| Warm start to useful local data | < 500 ms |
| Cached page navigation | < 50 ms |
| Uncached local page navigation | < 150 ms |
| Realtime event reflected after receipt | < 150 ms |
| Warm sync with no changes | ≤ 1 network round trip |

## What a warm start does today

1. `bootstrapLocalStore` waits for the selected log, then the storage type, then `activateLogContext`.
2. `resolveLedgerSession` waits for `GET /session` on every online start of a worker-managed tenant (JST has no
   `authToken`), before any local work starts.
3. `setActiveContext` runs `ensureCoreSchema`. `rebuildIfSchemaChanged` runs it again through `deps.ensureSchema`.
4. With the schema already current, each run still drops and recreates the `projection_events` view, drops six retired
   indexes, recreates the history index tables and indexes, reads `pragma_table_info('history_actions')` and runs
   `PRAGMA optimize`, all inside the schema lock that page queries wait behind.
5. Dynamic entity definitions load in `activateLogContext` and again in `rebuildIfSchemaChangedWith`.
6. Sync then makes three requests before the socket opens: `getLogMaintenance` (its hourly throttle is in memory, so
   every reload asks), `getEventPage`, and `getWorkspaceRestoreSupport`.

## Phase 1: warm-start fast path (runtime)

1. **Session in parallel with local work.** Bootstrap starts the session request at once and, while it is in flight,
   reads the selected log, opens SQLite and checks the schema. The verified session still gates `setActiveContext`, so
   no scoped row is read before identity is known. The schema check that runs early is the current-version path only,
   which needs no tenant or log; an older database waits for the session and migrates as before.
2. **One schema check per tab.** After the current-version path succeeds against the tab's database, later
   `ensureCoreSchema` calls in that tab return at once. Only the default database and the tenant's approved tables are
   remembered; tests and other databases always run the full check. Resetting local data reloads the page, which
   clears it.
3. **No writes when the schema is current.** The checkpoint tables and view, the query indexes and the history index
   are described by a fingerprint of their DDL, stored in `schema_meta`. When the stored fingerprint matches and the
   objects exist (one `sqlite_master` read), none of the statements run. A changed build changes the fingerprint and
   runs them once. `PRAGMA optimize` leaves the startup path: it runs once a day after the app is idle, and still after
   a full migration and a large catch-up.
4. **Dynamic definitions load once.** Bootstrap tells the rebuild check that the schema is ensured and the registry is
   loaded for this scope; the check reloads only after it rebuilds. A log switch keeps its activation load: the
   events it ingests before rebuilding may need the new log's definitions.

Verification: `db/schema-migration.test.ts` and `db/entity-scope.test.ts` (a changed fingerprint or a missing object
still repairs), a case that a failed or mismatched session never activates a context, and `pnpm -C dev check:ts`.

## Phase 2: refresh only what a batch touched

Implemented on `perf/warm-start`.

- **No manifest change.** A module's pages only read the module's own tables (checked for Finance, Health,
  Invoices, Gallery and Stash on 2026-12-13), so the generator emits `MODULE_REFRESH_SCOPES` (each module's refresh
  keys) and the runtime maps an event type to its entity by prefix, the entity to its feature, the feature to its
  module, and the module to its keys (`refreshTargetsFor` in `store/sync-invalidation.ts`). The core calendar entity
  maps to `app:calendar`. `app:history`, `app:developer`, `app:entities` and `app:entity-types` refresh on any
  change; their loaders only run on those core pages.
- **What still refreshes everything:** an event type that matches no entity (runtime-defined entities, entity type
  definitions, log-level events), a snapshot install, a log switch, a rebuild or schema change in another tab, and a
  tab message without event types (an older build).
- **Where the types come from:** realtime batches, downloaded pages and upload acknowledgements record their event
  types before the refresh queue runs; the queue refreshes the union of what accumulated since its last run. Tab
  messages (`TabChange.eventTypes`) carry the types of local commits and ingests, so another tab refreshes the same
  subset, also when it was hidden. A tab's own saves already refresh their page directly, unchanged.
- The Calendar page depends on every module key, so it still refreshes for any module change; that is correct, since
  it shows module data.

The gain is the open page not reloading after a remote batch it does not show. It is the base for phase 4's cache
eviction.

Verification: `store/refresh-targets.test.ts` (mapping, longest prefix, unknown types, modules not in the build), the
sync convergence suite unchanged.

## Phase 3: progressive pages

The Performance dashboard distinguishes three timings. Link navigation starts at the click.
**First useful paint** estimates when the first named region, cached data or completed page has painted
using two animation frames. **Page data rendered** waits for the full loader. **Route transition**
measures the router swap including teardown and mount, so it overlaps the other timings. Match
samples by navigation ID and compare cached visits separately. Validate targets on a representative phone.

- **Generic entity list** (`db/entities.ts`, `pages/entity`). The loader reads one page plus one extra row and publishes
  it as the `rows` region; the table renders it while the exact count and the editor's reference choices load. A page
  with no following row knows its total from its offset and skips `COUNT(*)`, so short lists and last pages run one
  query fewer. A page past the end counts first and shows the last page, as before. Reference labels for the shown
  rows come from one `IN (...)` query per reference field, which also fixes references past the editor's first
  hundred choices showing as raw ids.
- **Calendar** (`pages/calendar`). The week grid needs only the month and the source filter; the loader publishes
  them as the `grid` region before reading sources, month counts and pinned events, and the page paints the weeks from
  it. The full load then fills the summary, the source menu and the pinned card without reading the weeks again.
- **Stash** seeds the first feed block before the exact count, era and segment enrichment and library totals.
  Deep links and returns retain their exact positioning.
- **Health** publishes the selected day's diary before weekly budgets, suggestions and weight trends.
  Food, calorie, activity and weight events can invalidate different sets of pages.

Checked in the browser on the e2e build with 25 seeded calendar events: page 1 shows 20 rows and the exact count of 25,
page 2 shows 5 rows and the same total without a count, and Calendar paints its weeks, summary, agenda and pinned card
with month navigation working and no console errors.

## Phase 4: recently visited pages

Implemented on `perf/warm-start`.

- `page-data.svelte.ts` keeps the last eight page resources (route and workspace key) instead of one. Going back to a
  page reuses its resource: its last data shows at once and the page loads again in the background, through the same
  `refreshing` state a sync refresh uses. Pages that keep a stale view while loading (entity list, Calendar) need no
  change.
- **Leaving the cache.** When a change is applied, recently visited pages that may show it are forgotten, so they
  never come back with data known to be old: every refresh by key (`onInvalidation`: sync, other tabs, log tools,
  undo) and every local save (`signalLocalChange`, by its event types). A module page is tied to its module's keys
  through the feature paths (`pagesAffectedBy`); Calendar, entities, history, developer and unknown pages count as
  affected by any change. A change to the workspace (tenant or log) clears the cache. The open page is never forgotten;
  SvelteKit reloads it.
- **Scroll and filters.** Filters live in the URL, so they are part of the cache key. Scroll is left to the browser
  and SvelteKit's history restoration, which works better now that the content is there when it restores.
- A change that is not announced by key (a direct `invalidate` in a module, a page's own refresh) can leave a cached
  page one load behind; it shows its last data and the background load replaces it.

Checked in the browser on the e2e build: going back to the entity list shows its rows 1–2 ms after the URL changes
(the first visit waited for the queries). What remains before the URL changes is SvelteKit's navigation itself
(tearing down the previous page; 60–700 ms in the dev build), which this phase does not touch.

## Phase 5: warm sync

The launch path in `store/sync.svelte.ts` also handles a visible tab resuming or coming back online.

- **Maintenance check remembered across reloads.** The hourly snapshot check time is kept in `schema_meta`
  (`maintenance-checked:<tenant>:<log>`). The in-memory cache uses the same key. A reload within the hour skips
  `getLogMaintenance`. A timestamp in the future forces a new check after a clock correction.
- **Restore support:** already asked once per client session (`capabilitiesChecked` in the HTTP client); nothing to do.
- **Warm start over the socket.** On `startup`, `visible` or `online`, a device that already holds the log, has nothing
  waiting to upload, is online and visible, has realtime on and no snapshot check due, skips the HTTP download. The
  socket opens at the local cursor, replays what is missing in order and reports ready; a large gap still goes back to
  HTTP through `resynchronizeRealtime`. If the socket errors or closes before it is ready, a catch-up over HTTP starts
  at once instead of after the 5 s recovery delay. Pending edits, previous sync errors and known gaps keep the
  HTTP recovery path. An already healthy socket stays connected.
- **Overlapping wake events.** Visibility and network events share one sync cycle and wait for confirmation.
  Hiding the tab, going offline or switching logs retires the cycle. Late events and resync requests from the
  old socket cannot start work on its replacement. Manual sync, local saves and recovery run independently.
- **Prefetch.** While a full 512-event page is projected, the next page is already requested; it is used only when
  projection ended exactly where it starts.
- **Version lookups.** `currentVersionsFor` reads `entity_versions` with one `IN` query per 500 entities instead of
  one query per entity.
- **History index when idle.** `ensureHistoryIndex` after a sync waits for `requestIdleCallback` (at most 5 s), so it
  does not compete with the first page's queries. Planner statistics already moved to idle time in phase 1.

The convergence suite checks socket-only launch and resume, overlapping wake events, retired sockets,
offline edits, maintenance isolation between tenants, fallback before ready and paginated gap recovery.

Batched acknowledgement is not repeated here: deliveries 2 and 5 of the sync plan already made it one transaction and
added `append-batch-v1`.

## Phase 6: finished records in snapshots

Built as finished records, not as finished tables. Precomputed tables would have to match the schema version and every
module's projection version, and would go stale with each module release, while Ledger knows neither. A finished record
holds the newest value of every payload key, which no app version changes, and a device fills its tables from it in one
read per table (`buildRecordProjectionSQL`). Pending local edits, records changed since the snapshot and entities that
cannot be folded are still projected from events, in the same transaction. The page format is described in
`packages/ledger/README.md`.

On a copy of a real log (37,871 kept events, 16,076 records) an install took 0.67 s instead of 1.5 s in Node and
downloaded 3.7 MB instead of 5.8 MB compressed; all 37 tables, the claims and the versions were identical. A full rebuild
later on the same device took 0.30 s instead of 0.76 s. Not measured in a browser.

Older events are fetched only when something reaches behind the snapshot (Log history, undo, a restore, an edit conflict),
as before.

## Order and release

Phase 1 is one core release. Phases 2 and 3 land first for the core entity list and calendar, then per module.
Phase 4 needs phase 2. Phase 5 is runtime only and needs no Ledger change. Nothing here authorises a release or a
deployment.
