#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig, SCHEMA } from './config.mjs';
import { Http } from './http.mjs';
import { fetchDetails, crawlBadges } from './roblox.mjs';
import { StateStore } from './state.mjs';
import { loadPrev, computeChanges, writeOutput } from './assemble.mjs';

const MANDATORY = [
  { placeId: 566399244, name: 'Elemental Battlegrounds' },
  { placeId: 823323202, name: 'YIN/YANG Ninja Assassin' },
];
const TARGET = 500;

function initState() {
  return {
    schema: SCHEMA, runId: randomUUID().slice(0, 8), startedAt: Date.now(), complete: false,
    sourceEntries: null, candidates: [], resolvedPlaces: {}, details: {}, crawled: {}, failures: {},
    mandatoryStatus: {}, phase: 'source',
  };
}

function visitCount(game) { return Number.isSafeInteger(game?.v) && game.v >= 0 ? game.v : null; }

export async function runMostVisited(cfg, { out, stateDir, prevDir, log = console.log, fetchImpl, control = { stop: false } }) {
  if (!prevDir) throw new Error('A current database path from the data branch is required (--prev).');
  const prev = loadPrev(prevDir);
  if (!prev.ok) throw new Error(`Cannot read the current data-branch database: ${prev.error || 'current/manifest.json missing'}`);

  const http = new Http(cfg, { fetchImpl, log });
  const store = new StateStore(stateDir);
  let state = store.load();
  if (!state || state.schema !== SCHEMA || state.target !== TARGET) state = initState();
  if (state.complete) {
    log(`Most-visited source already complete: ${state.mostVisitedReport?.successfulRanked || 0}/${TARGET}; no crawl needed.`);
    return { code: 0, skipped: true, report: state.mostVisitedReport };
  }
  state.target = TARGET;
  const start = Date.now();
  const deadline = start + cfg.budgetMinutes * 60000;
  const stopNow = () => control.stop || Date.now() >= deadline;

  if (!state.sourceEntries) {
    const response = await http.getJson(cfg.rolimonsUrl);
    if (!response.games || typeof response.games !== 'object') throw new Error('Rolimons gamelist response had no games object');
    state.sourceEntries = Object.entries(response.games).map(([id, values]) => ({
      placeId: Number(id), name: Array.isArray(values) ? String(values[0] || '') : '',
    })).filter((x) => Number.isSafeInteger(x.placeId) && x.placeId > 0);
    state.sourceEntries.forEach((entry) => { entry.sourceName = entry.name; });
    state.phase = 'resolve';
    store.save(state);
    log(`Rolimons source candidates: ${state.sourceEntries.length}; coverage is limited to Rolimons' curated list.`);
  }

  // Resolve every source place to a universe. Only the resolver and Roblox's
  // per-universe details API provide the keys and lifetime visit totals needed
  // to rank this third-party candidate list.
  if (state.phase !== 'crawl') {
    let resolveCount = 0;
    for (const entry of state.sourceEntries) {
      if (state.resolvedPlaces[entry.placeId]) continue;
      if (stopNow()) break;
      try {
        const result = await http.getJson(`${cfg.baseUniverses}/v1/places/${entry.placeId}/universe`);
        const u = Number(result.universeId);
        state.resolvedPlaces[entry.placeId] = Number.isSafeInteger(u) && u > 0 ? u : null;
      } catch (e) {
        state.resolvedPlaces[entry.placeId] = null;
        state.failures[`place:${entry.placeId}`] = { stage: 'resolve', error: e.message, status: e.status ?? null };
      }
      if (++resolveCount % 25 === 0) store.save(state);
    }
  }
  for (const forced of MANDATORY) {
    if (state.resolvedPlaces[forced.placeId]) continue;
    if (stopNow()) break;
    try {
      const result = await http.getJson(`${cfg.baseUniverses}/v1/places/${forced.placeId}/universe`);
      const u = Number(result.universeId);
      state.resolvedPlaces[forced.placeId] = Number.isSafeInteger(u) && u > 0 ? u : null;
    } catch (e) {
      state.resolvedPlaces[forced.placeId] = null;
      state.failures[`place:${forced.placeId}`] = { stage: 'resolve', error: e.message, status: e.status ?? null };
    }
  }

  const existingIds = new Set(prev.games.keys());
  const sourceUniverseIds = new Set(Object.values(state.resolvedPlaces).filter((u) => Number.isSafeInteger(u) && u > 0));
  if (state.phase !== 'crawl') {
    const unique = new Map();
    for (const entry of state.sourceEntries) {
      const universeId = state.resolvedPlaces[entry.placeId];
      if (!universeId || existingIds.has(universeId)) continue;
      if (!unique.has(universeId)) unique.set(universeId, { universeId, placeId: entry.placeId, name: entry.sourceName });
    }
    const sourceCandidates = [...unique.values()];
    // Enrich and persist details in batches so a time-limited run can resume.
    const detailed = new Set(Object.keys(state.details).map(Number));
    for (let i = 0; i < sourceCandidates.length && !stopNow(); i += 50) {
      const batch = sourceCandidates.slice(i, i + 50).filter((c) => !detailed.has(c.universeId));
      if (!batch.length) continue;
      try {
        const got = await fetchDetails({ http, cfg, ids: batch.map((c) => c.universeId) });
        for (const c of batch) {
          const d = got[c.universeId];
          if (d && visitCount(d) !== null) state.details[c.universeId] = d;
          else state.failures[c.universeId] = { stage: 'details', error: 'no valid lifetime visits value returned', status: null };
        }
      } catch (e) {
        for (const c of batch) state.failures[c.universeId] = { stage: 'details', error: e.message, status: e.status ?? null };
      }
      store.save(state);
    }
    const resolutionComplete = state.sourceEntries.every((e) => Object.hasOwn(state.resolvedPlaces, e.placeId)) && MANDATORY.every((m) => Object.hasOwn(state.resolvedPlaces, m.placeId));
    const detailsComplete = sourceCandidates.every((c) => state.details[c.universeId] || state.failures[c.universeId]?.stage === 'details');
    state.candidates = sourceCandidates.filter((c) => state.details[c.universeId]);
    state.candidates.sort((a, b) => state.details[b.universeId].v - state.details[a.universeId].v || a.universeId - b.universeId);
    state.candidates.forEach((c, i) => { c.visitRank = i + 1; });
    state.phase = resolutionComplete && detailsComplete ? 'crawl' : 'details';
    store.save(state);
  }

  const existingRanked = [...prev.games.values()].filter((g) => g.vs === 1).length;
  const isRankedSuccess = (u) => !!state.crawled[u] && state.details[u] && !state.crawled[u].forced;
  const rankedSuccess = () => existingRanked + Object.keys(state.crawled).filter((u) => isRankedSuccess(Number(u)) && !prev.games.has(Number(u))).length;
  let pointer = 0, active = 0, completedRequests = 0, budgetHit = false;
  const nextRanked = () => {
    while (pointer < state.candidates.length) {
      const c = state.candidates[pointer++];
      const u = c.universeId;
      if (prev.games.has(u) || state.crawled[u] || state.failures[u]) continue;
      if (rankedSuccess() + active >= TARGET) return null;
      return c;
    }
    return null;
  };
  const worker = async () => {
    for (;;) {
      if (stopNow()) { budgetHit = true; return; }
      const c = nextRanked();
      if (!c) { if (!active) return; await new Promise((r) => setTimeout(r, 100)); continue; }
      active++;
      try {
        const result = await crawlBadges({ http, cfg, universeId: c.universeId });
        state.crawled[c.universeId] = { rows: result.rows, pages: result.pages, reachedEnd: result.reachedEnd, dupes: result.dupes, at: Date.now(), rank: c.visitRank };
      } catch (e) {
        state.failures[c.universeId] = { stage: 'crawl', error: e.message, status: e.status ?? null };
        log(`most-visited game ${c.universeId} FAILED: ${e.message}`);
      } finally {
        active--;
        if (++completedRequests % cfg.checkpointEveryGames === 0) store.save(state);
      }
    }
  };
  if (state.phase === 'crawl') await Promise.all(Array.from({ length: cfg.concurrency }, worker));

  // Mandatory games already in the ranked successes are covered. Otherwise,
  // fetch them as explicit additions after the 500 ranked successes.
  const forcedResults = {};
  for (const mandatory of MANDATORY) {
    if (state.phase !== 'crawl') break;
    const universeId = state.resolvedPlaces[mandatory.placeId];
    if (!universeId || prev.games.has(universeId) || (state.crawled[universeId] && !state.crawled[universeId].forced)) continue;
    if (rankedSuccess() < TARGET && state.candidates.some((c) => c.universeId === universeId && !state.failures[universeId])) continue;
    if (state.crawled[universeId]?.forced) continue;
    if (stopNow()) { budgetHit = true; break; }
    let d = state.details[universeId];
    if (!d) {
      try { d = (await fetchDetails({ http, cfg, ids: [universeId] }))[universeId]; }
      catch (e) { forcedResults[mandatory.placeId] = { status: 'failed', error: e.message }; state.mandatoryStatus[mandatory.placeId] = forcedResults[mandatory.placeId]; continue; }
    }
    if (!d || visitCount(d) === null) { forcedResults[mandatory.placeId] = { status: 'failed', error: 'lifetime visits unavailable' }; state.mandatoryStatus[mandatory.placeId] = forcedResults[mandatory.placeId]; continue; }
    try {
      const result = await crawlBadges({ http, cfg, universeId });
      state.details[universeId] = d;
      state.crawled[universeId] = { rows: result.rows, pages: result.pages, reachedEnd: result.reachedEnd, dupes: result.dupes, at: Date.now(), forced: true, placeId: mandatory.placeId };
      forcedResults[mandatory.placeId] = { status: 'added', universeId };
      state.mandatoryStatus[mandatory.placeId] = forcedResults[mandatory.placeId];
    } catch (e) {
      forcedResults[mandatory.placeId] = { status: 'failed', universeId, error: e.message };
      state.mandatoryStatus[mandatory.placeId] = forcedResults[mandatory.placeId];
    }
  }
  store.save(state);

  const rankedList = state.candidates;
  const rankedCrawled = Object.entries(state.crawled).filter(([u, c]) => !c.forced && state.details[u] && !prev.games.has(Number(u))).length;
  const successes = existingRanked + rankedCrawled;
  const exhausted = state.phase === 'crawl' && !budgetHit && successes < TARGET && rankedList.every((c) => prev.games.has(c.universeId) || state.crawled[c.universeId] || state.failures[c.universeId]);
  const mandatorySatisfied = MANDATORY.every((m) => {
    const u = state.resolvedPlaces[m.placeId];
    return !!(u && (prev.games.has(u) || state.crawled[u]));
  });
  const complete = (successes >= TARGET || exhausted) && mandatorySatisfied;
  const report = {
    source: 'Rolimons public gamelist (curated candidate coverage only); Roblox public place-to-universe resolver and games API lifetime visits',
    coverageLimitation: 'Not a global Roblox ranking: Rolimons is a curated list, so games missing from that list cannot be ranked or included.',
    rankingMetric: 'Roblox games API visits, sorted descending; this is cumulative lifetime visits, not current playing/CCU.',
    targetSuccessfulRankedGames: TARGET, successfulRanked: successes,
    rankedCandidatesWithVisitData: rankedList.length,
    existingGamesExcluded: [...sourceUniverseIds].filter((u) => existingIds.has(u)).length,
    unresolvedPlaces: Object.values(state.resolvedPlaces).filter((u) => !u).length,
    addedThisRun: Object.keys(state.crawled).filter((u) => !prev.games.has(Number(u))).length,
    mandatoryGames: MANDATORY.map((m) => {
      const u = state.resolvedPlaces[m.placeId];
      const old = u && prev.games.get(u);
      const c = u && state.crawled[u];
      return { placeId: m.placeId, name: m.name, universeId: u ?? null, status: old ? 'already-in-database' : c ? 'included' : state.mandatoryStatus[m.placeId]?.status || forcedResults[m.placeId]?.status || (state.failures[u]?.stage ? 'failed' : 'pending'), visitRank: c?.rank ?? null };
    }),
    status: complete ? (successes >= TARGET ? 'complete' : 'source-exhausted') : 'in-progress',
    failures: Object.entries(state.failures).filter(([k]) => !k.startsWith('place:')).length,
    checkedAt: new Date().toISOString(),
  };
  state.mostVisitedReport = report;
  state.complete = complete;
  state.phase = complete ? 'complete' : 'crawl';
  store.save(state);

  // Preserve the checked-out database and add only newly crawled games.
  const games = new Map(prev.games);
  for (const [uText, crawled] of Object.entries(state.crawled)) {
    const u = Number(uText);
    if (games.has(u) || !state.details[u]) continue;
    const rows = crawled.rows.map((r) => { const row = r.slice(); row[10] = row[10] || Math.floor(crawled.at / 1000); return row; }).sort((a, b) => a[0] - b[0]);
    const candidate = state.candidates.find((c) => c.universeId === u);
    const forcedOnly = !!crawled.forced;
    games.set(u, { ...state.details[u], rk: null, top: 0, pg: crawled.pages, pe: crawled.reachedEnd ? 1 : 0, bc: rows.length, crawled: Math.floor(crawled.at / 1000), b: rows, vs: forcedOnly ? 0 : 1, vf: forcedOnly ? 1 : undefined, vr: candidate?.visitRank ?? null });
  }
  const changes = computeChanges(prev, games, [], cfg);
  // Preserve the primary workflow's discovery output and its failure report.
  state.discoverySources = prev.manifest.discovery || [];
  const manifest = writeOutput({ out, games, failedGames: prev.manifest.failedGames || [], changes, state, cfg, now: Math.floor(Date.now() / 1000), prev, stats: http.stats, shortfall: prev.manifest?.shortfall ?? 0 });
  log(`Most-visited source ${report.status}: ranked=${successes}/${TARGET}, new=${report.addedThisRun}, failures=${report.failures}.`);
  return { code: complete ? 0 : 4, manifest, report };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
  const cfg = loadConfig(process.env, args['budget-minutes'] ? { budgetMinutes: Number(args['budget-minutes']) } : {});
  const control = { stop: false };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { console.log(`received ${signal}, saving progress...`); control.stop = true; });
  runMostVisited(cfg, { out: args.out || 'out', stateDir: args.state || 'state/most-visited', prevDir: args.prev || null, control })
    .then((result) => process.exit(result.code))
    .catch((error) => { console.error('FATAL', error); process.exit(1); });
}
