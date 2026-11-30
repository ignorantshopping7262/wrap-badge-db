# wrap-badge-db

Builds and auto-updates the badge database used by the **Wrap it up** Roblox game.

## What it produces (on the `data` branch, folder `current/`)

| File | Content |
|---|---|
| `manifest.json` | version, totals, shard list (`f`, content hash `h`, id-set hash `ih`, counts), failed games, discovery report, change counts |
| `shards/sNN.json` | games bucketed by `universeId % 64`; each game has ALL its badges (compact arrays, field order in `manifest.badgeFields`) |
| `changelog.json` | last 60 runs: games entering/leaving, badges added/removed/disabled/enabled/changed |
| `latest-changes.json` | itemised changes of the latest run |

Badge row = `[id, name, description, iconImageId, enabled(1/0), created, updated, awardedCount, pastDayAwarded, winRate, firstSeen]` (unix seconds).
`firstSeen` is the generator run in which the badge was first discovered. The game uses it to find which badges a player has not been checked against yet.
Game records include compact statistics `pl` (playing), `up` (updated, Unix seconds), `cn` (creator name), `ci` (creator ID), and `v` (visits) when Roblox returns valid values. Zero counts are retained; unavailable values are omitted. Older `vis` visit values are migrated to `v` when loading the previous database.

## One-time setup (the only manual part)

1. Create a **public** GitHub repository (public = free Actions minutes and a readable raw URL) and push this folder to it.
2. Repo **Settings > Actions > General > Workflow permissions** = *Read and write permissions*.
3. **Actions** tab > *Update badge database* > **Run workflow**. The first run creates the `data` branch.
4. When it is green, your database URL is  
   `https://raw.githubusercontent.com/<you>/<repo>/data/current/`  
   Put exactly that (with the trailing slash) into `ReplicatedStorage.WrapShared.Config.DatasetBaseUrl` in Studio.
5. In Studio: **Game Settings > Security > Allow HTTP Requests** = ON (and publish the place).

After that the workflow runs every 6 hours by itself.

## Behaviour

* **Discovery**: explore-api sorts (`DISCOVERY_SORTS`), merged in order, rank = position. If that yields fewer than the target, the Rolimons list is used as fallback. Whatever is found is reported in `manifest.discovery`; a short list sets `manifest.shortfall` and the run exits 3.
* **Separate lifetime-visits source**: `.github/workflows/update-most-visited.yml` reads `current/` from the `data` branch, fetches Rolimons' curated place list, resolves places to universe IDs, reads `visits` from Roblox's games API, and sorts candidates by that lifetime total (descending). It crawls only IDs absent from the checked-out database until 500 additional ranked candidates succeed or the source is exhausted. Elemental Battlegrounds (place `566399244`) and YIN/YANG Ninja Assassin (place `823323202`) are also added when absent, even beyond the ranked 500. These records go into the same shards and badge arrays as the main source, carry `vs`/`vr`/`vf` source markers, and are retained across normal refreshes. `manifest.mostVisited` records progress, ranks, exclusions, mandatory-game status, and the limitation: Rolimons is curated, so this is not a global Roblox ranking. The daily workflow uses its own resumable state and does not invoke the existing 2,500-game crawl.
* **Pagination**: every badge list is walked with `limit=100` until the API returns no cursor. `pe=1` on a game = reached the end.
* **Failures are never silent**: HTTP 5xx/timeouts/429 are retried with backoff (`Retry-After` honoured, global slow-down); permanent errors are listed in `manifest.failedGames`; a failed game is replaced by the next ranked candidate and its last known data is carried forward (`stale=1`).
* **Resume**: progress is checkpointed (atomically) to `data/state/crawl-state.json`. A run that hits the time budget or is cancelled exits 4, publishes nothing, and the next run continues (up to 48 h later).
* **Change detection**: compared with the previous `current/`. Games that leave the top list are kept (`top=0`) for 90 days.
* **Publish gate**: `src/verify.mjs` re-hashes every shard and checks counts; if it fails, nothing is published.

Exit codes: 0 clean, 3 complete with failed games / shortfall (still published, workflow shows red), 4 stopped early (resume next run), 1 fatal.

## Tests

`node test/run-tests.mjs` runs the generator against a local mock of the Roblox APIs (pagination, 429/500, dead games, interruption + resume, change detection, shortfall, tampering). These tests cover the generator's logic; they do **not** touch the real Roblox endpoints.
