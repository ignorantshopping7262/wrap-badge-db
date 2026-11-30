import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA } from './config.mjs';
import { BADGE_FIELDS } from './roblox.mjs';

const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);

export function loadPrev(dir) {
  const res = { games: new Map(), manifest: null, changelog: [], ok: false, error: null };
  if (!dir || !existsSync(join(dir, 'manifest.json'))) return res; // first run: nothing to compare with
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    for (const s of manifest.shards) {
      const sh = JSON.parse(readFileSync(join(dir, s.f), 'utf8'));
      for (const g of sh.games) {
        // Migrate the former compact visits key while loading older databases.
        if (g.v === undefined && typeof g.vis === 'number' && Number.isFinite(g.vis) && g.vis >= 0) g.v = g.vis;
        delete g.vis;
        res.games.set(g.u, g);
      }
    }
    res.manifest = manifest;
    res.ok = true;
    if (existsSync(join(dir, 'changelog.json'))) res.changelog = JSON.parse(readFileSync(join(dir, 'changelog.json'), 'utf8'));
  } catch (e) {
    res.games = new Map();
    res.error = e.message;
  }
  return res;
}

export function buildGames({ state, prev, cfg, now }) {
  const games = new Map();
  const failedGames = [];
  const ok = [];
  for (const c of state.candidates) {
    const cr = state.crawled[c.universeId], d = state.details[c.universeId];
    if (cr && d) ok.push(c);
  }
  ok.sort((a, b) => a.rank - b.rank);
  for (const c of ok.slice(0, cfg.target)) {
    const d = state.details[c.universeId], cr = state.crawled[c.universeId];
    const prevFs = new Map((prev.games.get(c.universeId)?.b || []).map((r) => [r[0], r[10]]));
    const b = cr.rows.map((r) => { const row = r.slice(); row[10] = prevFs.get(row[0]) || now; return row; }).sort((x, y) => x[0] - y[0]);
    games.set(c.universeId, { ...d, rk: c.rank, top: 1, pg: cr.pages, pe: cr.reachedEnd ? 1 : 0, bc: b.length, crawled: Math.floor(cr.at / 1000), b });
  }
  // Failures are never dropped silently: they are listed in the manifest, and the last known data is carried forward.
  for (const [uid, f] of Object.entries(state.failures)) {
    const u = Number(uid);
    if (games.has(u)) continue;
    const cand = state.candidates.find((c) => c.universeId === u);
    const p = prev.games.get(u);
    let carried = false;
    if (p && cand && cand.rank <= cfg.target * 1.15) { games.set(u, { ...p, top: 1, rk: cand.rank, stale: 1 }); carried = true; }
    failedGames.push({ u, rank: cand?.rank ?? null, stage: f.stage, error: f.error, status: f.status ?? null, carriedForward: carried });
  }
  // Games that left the top list are retained for a while (so a player's old badges keep their metadata), then purged.
  const purged = [];
  for (const [u, p] of prev.games) {
    if (games.has(u)) continue;
    // The independent lifetime-visits collection is permanent and must survive
    // ordinary 2,500-game refreshes without being promoted into the core list.
    if (p.vs || p.vf) { games.set(u, { ...p, top: 0 }); continue; }
    const left = p.left || now;
    if (now - left > cfg.retainDroppedDays * 86400) { purged.push(u); continue; }
    games.set(u, { ...p, top: 0, left });
  }
  for (const g of games.values()) if (g.top === 1) delete g.left;
  return { games, failedGames, purged };
}

export function computeChanges(prev, games, purged, cfg) {
  const cap = cfg.detailCap;
  const L = { gamesAdded: [], gamesLeftTop: [], gamesReturned: [], gamesPurged: purged.slice(0, cap), badgesAdded: [], badgesRemoved: [], badgesDisabled: [], badgesEnabled: [], badgesChanged: [] };
  const counts = { gamesAdded: 0, gamesLeftTop: 0, gamesReturned: 0, gamesPurged: purged.length, badgesAdded: 0, badgesAddedInNewGames: 0, badgesRemoved: 0, badgesDisabled: 0, badgesEnabled: 0, badgesChanged: 0 };
  const push = (k, v) => { counts[k]++; if (L[k].length < cap) L[k].push(v); };
  if (!prev.ok) return { counts, details: L, comparedAgainstPrevious: false };
  for (const [u, g] of games) {
    const p = prev.games.get(u);
    if (!p) { if (g.top) { push('gamesAdded', { u, n: g.n, rk: g.rk }); counts.badgesAddedInNewGames += g.b.length; } continue; }
    if (p.top && !g.top) push('gamesLeftTop', { u, n: g.n });
    if (!p.top && g.top) push('gamesReturned', { u, n: g.n, rk: g.rk });
    if (g.stale || !g.top && !p.top) continue;
    const pm = new Map(p.b.map((r) => [r[0], r])), nm = new Map(g.b.map((r) => [r[0], r]));
    for (const r of g.b) {
      const o = pm.get(r[0]);
      if (!o) { push('badgesAdded', { id: r[0], u, name: r[1] }); continue; }
      if (o[4] === 1 && r[4] === 0) push('badgesDisabled', { id: r[0], u, name: r[1] });
      else if (o[4] === 0 && r[4] === 1) push('badgesEnabled', { id: r[0], u, name: r[1] });
      const f = [];
      if (o[1] !== r[1]) f.push('name');
      if (o[2] !== r[2]) f.push('description');
      if (o[3] !== r[3]) f.push('icon');
      if (f.length) push('badgesChanged', { id: r[0], u, fields: f, from: f.includes('name') ? o[1] : undefined, to: f.includes('name') ? r[1] : undefined });
    }
    for (const o of p.b) if (!nm.has(o[0])) push('badgesRemoved', { id: o[0], u, name: o[1] });
  }
  return { counts, details: L, comparedAgainstPrevious: true };
}

export function writeOutput({ out, games, failedGames, changes, state, cfg, now, prev, stats, shortfall }) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'shards'), { recursive: true });
  const buckets = new Map();
  for (const g of games.values()) {
    const k = g.u % cfg.shardCount;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(g);
  }
  const shards = [];
  let totalBadges = 0, enabled = 0, topGames = 0, retained = 0, paginated = 0, pages = 0;
  for (const [k, list] of [...buckets].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => a.u - b.u);
    const text = JSON.stringify({ schema: SCHEMA, runId: state.runId, bucket: k, games: list });
    const f = `shards/s${String(k).padStart(2, '0')}.json`;
    writeFileSync(join(out, f), text);
    const nb = list.reduce((n, g) => n + g.b.length, 0);
    const idsHash = sha(list.map((g) => `${g.u}|${g.b.map((r) => r[0]).join(',')}`).join('\n'));
    shards.push({ f, h: sha(text), ih: idsHash, games: list.length, badges: nb, bytes: Buffer.byteLength(text) });
  }
  for (const g of games.values()) {
    totalBadges += g.b.length;
    enabled += g.b.filter((r) => r[4] === 1).length;
    if (g.top) topGames++; else retained++;
    if (g.pe === 1) paginated++;
    pages += g.pg || 0;
  }
  const manifest = {
    schema: SCHEMA, runId: state.runId, generatedAt: now, generatedAtIso: new Date(now * 1000).toISOString(),
    dbVersion: sha(shards.map((s) => s.f + s.h).join('|')),
    rankMetric: `discovery order across explore sorts [${cfg.sortIds.join(', ')}] (rank 1 = first); not a guaranteed popularity ordering beyond what those sorts return`,
    mostVisited: state.mostVisitedReport ?? prev.manifest?.mostVisited ?? null,
    target: cfg.target, topGames, retainedGames: retained, totalGames: games.size, shortfall,
    totalBadges, enabledBadges: enabled, disabledBadges: totalBadges - enabled,
    shardCount: cfg.shardCount, badgeFields: BADGE_FIELDS,
    shards,
    coverage: { gamesWithPaginationToEnd: paginated, gamesStale: [...games.values()].filter((g) => g.stale).length, badgePagesFetchedThisDb: pages },
    failedGames,
    discovery: state.discoverySources,
    changes: changes.counts, comparedAgainstPrevious: changes.comparedAgainstPrevious,
    http: stats,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  writeFileSync(join(out, 'latest-changes.json'), JSON.stringify({ generatedAt: now, counts: changes.counts, details: changes.details }));
  const entry = { generatedAt: now, iso: manifest.generatedAtIso, dbVersion: manifest.dbVersion, topGames, totalBadges, counts: changes.counts, failedGames: failedGames.length, shortfall };
  writeFileSync(join(out, 'changelog.json'), JSON.stringify([entry, ...prev.changelog].slice(0, cfg.changelogKeep)));
  return manifest;
}
