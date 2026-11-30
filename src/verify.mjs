#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);

// Integrity check of a generated database directory. Exit code 1 = do NOT publish.
export function verify(dir, log = console.log) {
  const errors = [];
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  let games = 0, badges = 0, paginated = 0, stale = 0, top = 0;
  const badgeOwner = new Map(), dupes = [], visitRanked = [];
  for (const s of m.shards) {
    const p = join(dir, s.f);
    if (!existsSync(p)) { errors.push(`missing shard ${s.f}`); continue; }
    const text = readFileSync(p, 'utf8');
    if (sha(text) !== s.h) errors.push(`hash mismatch ${s.f}`);
    const sh = JSON.parse(text);
    if (sh.runId !== m.runId) errors.push(`runId mismatch ${s.f}`);
    let nb = 0;
    for (const g of sh.games) {
      games++; nb += g.b.length;
      if (g.pe === 1) paginated++;
      if (g.stale) stale++;
      if (g.top) top++;
      if (g.vs === 1) {
        if (!Number.isSafeInteger(g.vr) || g.vr < 1 || !Number.isSafeInteger(g.v) || g.v < 0) errors.push(`most-visited game ${g.u} is missing a valid rank or lifetime visits`);
        else visitRanked.push({ u: g.u, rank: g.vr, visits: g.v });
      }
      if (!g.stale && !g.pe && g.top) errors.push(`game ${g.u} not paginated to end and not marked stale`);
      for (const r of g.b) { if (badgeOwner.has(r[0]) && badgeOwner.get(r[0]) !== g.u) dupes.push(r[0]); badgeOwner.set(r[0], g.u); }
    }
    badges += nb;
    if (nb !== s.badges || sh.games.length !== s.games) errors.push(`count mismatch ${s.f}`);
  }
  if (games !== m.totalGames) errors.push(`totalGames ${m.totalGames} != ${games}`);
  if (badges !== m.totalBadges) errors.push(`totalBadges ${m.totalBadges} != ${badges}`);
  if (top === 0) errors.push('no top games');
  visitRanked.sort((a, b) => a.rank - b.rank);
  for (let i = 1; i < visitRanked.length; i++) {
    if (visitRanked[i - 1].rank === visitRanked[i].rank) errors.push(`duplicate most-visited rank ${visitRanked[i].rank}`);
    if (visitRanked[i - 1].visits < visitRanked[i].visits) errors.push(`most-visited ranks are not sorted by lifetime visits at rank ${visitRanked[i].rank}`);
  }
  const summary = { uniqueGames: games, topGames: top, retainedGames: games - top, totalBadges: badges, gamesPaginatedToEnd: paginated, staleGames: stale, failedGames: m.failedGames.length, shortfall: m.shortfall, badgeIdsSharedByMultipleGames: dupes.length, errors };
  log(JSON.stringify(summary, null, 1));
  return { ok: errors.length === 0, summary };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const r = verify(process.argv[2] || 'out');
  process.exit(r.ok ? 0 : 1);
}
