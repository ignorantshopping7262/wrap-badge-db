#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig, SCHEMA } from './config.mjs';
import { Http } from './http.mjs';
import { discover } from './discover.mjs';
import { fetchDetails, crawlBadges } from './roblox.mjs';
import { StateStore } from './state.mjs';
import { loadPrev, buildGames, computeChanges, writeOutput } from './assemble.mjs';

// Exit codes: 0 = complete and clean | 3 = complete but some games failed / fewer than target found (published, flagged)
//             4 = stopped early (time budget or signal): progress saved, NOT published, next run resumes | 1 = fatal error
export async function run(cfg, { out, stateDir, prevDir, log = console.log, fetchImpl, control = { stop: false } }) {
  const startedAt = Date.now();
  const deadline = startedAt + cfg.budgetMinutes * 60000;
  const http = new Http(cfg, { fetchImpl, log });
  const store = new StateStore(stateDir);

  let state = store.load();
  if (state && (state.complete || state.schema !== SCHEMA || startedAt - state.startedAt > cfg.resumeMaxAgeHours * 3600e3)) state = null;
  const resumed = !!state;
  if (!state) state = { schema: SCHEMA, runId: randomUUID().slice(0, 8), startedAt, complete: false, candidates: null, discoverySources: [], details: {}, crawled: {}, failures: {} };
  state.failures = {}; // failed games are retried on every resume
  log(resumed ? `Resuming run ${state.runId}: ${Object.keys(state.crawled).length} games already crawled` : `Starting run ${state.runId}`);

  const stopNow = () => control.stop || Date.now() > deadline;

  // 1. discovery
  if (!state.candidates) {
    const d = await discover({ http, cfg, log });
    state.candidates = d.candidates;
    state.discoverySources = d.sources;
    store.save(state);
  }
  if (state.candidates.length === 0) { log('FATAL: discovery returned no games'); return { code: 1 }; }

  // 2. details
  const needDetails = state.candidates.filter((c) => !state.details[c.universeId]).map((c) => c.universeId);
  for (let i = 0; i < needDetails.length; i += 50) {
    if (stopNow()) break;
    const batch = needDetails.slice(i, i + 50);
    try {
      const got = await fetchDetails({ http, cfg, ids: batch });
      for (const u of batch) {
        if (got[u]) state.details[u] = got[u];
        else state.failures[u] = { stage: 'details', error: 'universe not returned by games API (hidden/terminated?)' };
      }
    } catch (e) {
      for (const u of batch) state.failures[u] = { stage: 'details', error: e.message, status: e.status };
    }
  }
  store.save(state);

  // 3. badge crawl: take candidates in rank order; a failed game is replaced by the next candidate until `target` succeed.
  let ptr = 0, inflight = 0, done = 0, okCount = 0, budgetHit = false;
  for (const c of state.candidates) if (state.crawled[c.universeId] && state.details[c.universeId]) okCount++;
  const next = () => {
    while (ptr < state.candidates.length) {
      const c = state.candidates[ptr];
      const u = c.universeId;
      if (state.crawled[u] || state.failures[u] || !state.details[u]) { ptr++; continue; }
      if (okCount + inflight >= cfg.target) return null;
      ptr++;
      return c;
    }
    return null;
  };
  const worker = async () => {
    for (;;) {
      if (stopNow()) { budgetHit = true; return; }
      const c = next();
      if (!c) { if (inflight === 0) return; await sleep(150); continue; }
      inflight++;
      try {
        const r = await crawlBadges({ http, cfg, universeId: c.universeId });
        state.crawled[c.universeId] = { rows: r.rows, pages: r.pages, reachedEnd: r.reachedEnd, dupes: r.dupes, at: Date.now() };
        okCount++;
      } catch (e) {
        state.failures[c.universeId] = { stage: 'crawl', error: e.message, status: e.status };
        log(`game ${c.universeId} FAILED: ${e.message}`);
      } finally {
        inflight--;
        if (++done % cfg.checkpointEveryGames === 0) { store.save(state); log(`progress: ${okCount}/${cfg.target} games crawled, ${http.stats.requests} requests`); }
      }
    }
  };
  await Promise.all(Array.from({ length: cfg.concurrency }, worker));
  store.save(state);

  const remaining = state.candidates.some((c) => !state.crawled[c.universeId] && !state.failures[c.universeId]);
  const unfinished = remaining && okCount < cfg.target;
  if (budgetHit && unfinished) {
    log(`STOPPED EARLY (${control.stop ? 'signal' : 'time budget'}) with ${okCount}/${cfg.target} games crawled. State saved; the next run resumes. Nothing was published.`);
    return { code: 4 };
  }

  // 4. assemble + write
  const now = Math.floor(startedAt / 1000);
  const prev = loadPrev(prevDir);
  if (prevDir && prev.error) log(`WARNING: previous database could not be read (${prev.error}); change detection is degraded for this run`);
  const { games, failedGames, purged } = buildGames({ state, prev, cfg, now });
  const changes = computeChanges(prev, games, purged, cfg);
  const topCount = [...games.values()].filter((g) => g.top).length;
  const shortfall = Math.max(0, cfg.target - topCount);
  const manifest = writeOutput({ out, games, failedGames, changes, state, cfg, now, prev, stats: http.stats, shortfall });

  state = { schema: SCHEMA, runId: state.runId, startedAt: state.startedAt, complete: true, finishedAt: Date.now() }; // slim: full state is only needed for resuming
  store.save(state);

  log(`DONE run ${manifest.runId}: topGames=${manifest.topGames} retained=${manifest.retainedGames} badges=${manifest.totalBadges} paginatedToEnd=${manifest.coverage.gamesWithPaginationToEnd}/${manifest.totalGames} failed=${failedGames.length} shortfall=${shortfall}`);
  log(`changes: ${JSON.stringify(changes.counts)}`);
  return { code: failedGames.length || shortfall ? 3 : 0, manifest };
}

// ---- CLI ----
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
  const cfg = loadConfig(process.env, args['budget-minutes'] ? { budgetMinutes: Number(args['budget-minutes']) } : {});
  const control = { stop: false };
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { console.log(`received ${s}, saving progress...`); control.stop = true; });
  run(cfg, { out: args.out || 'out', stateDir: args.state || 'state', prevDir: args.prev || null, control })
    .then((r) => process.exit(r.code))
    .catch((e) => { console.error('FATAL', e); process.exit(1); });
}
