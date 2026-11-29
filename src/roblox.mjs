import { HttpError } from './http.mjs';

export const BADGE_FIELDS = ['id', 'name', 'description', 'iconImageId', 'enabled', 'created', 'updated', 'awardedCount', 'pastDayAwarded', 'winRate', 'firstSeen'];
const iso = (s) => { const t = Date.parse(s); return Number.isFinite(t) ? Math.floor(t / 1000) : 0; };
const count = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
const creatorId = (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const creatorName = (s) => typeof s === 'string' && s.trim() ? s : undefined;
const updatedSeconds = (s) => {
  if (typeof s !== 'string' || !s.trim()) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
};

// Universe details, 50 per request (API allows up to 100).
export async function fetchDetails({ http, cfg, ids }) {
  const j = await http.getJson(`${cfg.baseGames}/v1/games?universeIds=${ids.join(',')}`);
  if (!Array.isArray(j.data)) throw new HttpError('games response had no data array');
  const out = {};
  for (const g of j.data) {
    const game = {
      u: g.id, n: g.name, rp: g.rootPlaceId ?? null,
      g: g.genre ?? null, g1: g.genre_l1 ?? null, g2: g.genre_l2 ?? null,
      cr: iso(g.created),
      fav: g.favoritedCount ?? 0, mx: g.maxPlayers ?? 0,
      ct: g.creator?.type ?? null, cv: g.creator?.hasVerifiedBadge ? 1 : 0,
    };
    const pl = count(g.playing), up = updatedSeconds(g.updated), cn = creatorName(g.creator?.name);
    const ci = creatorId(g.creator?.id), v = count(g.visits);
    if (pl !== undefined) game.pl = pl;
    if (up !== undefined) game.up = up;
    if (cn !== undefined) game.cn = cn;
    if (ci !== undefined) game.ci = ci;
    if (v !== undefined) game.v = v;
    out[g.id] = game;
  }
  return out;
}

function toRow(b) {
  if (!Number.isInteger(b.id)) throw new Error(`badge without integer id: ${JSON.stringify(b).slice(0, 120)}`);
  const s = b.statistics || {};
  return [
    b.id, b.name ?? '', b.description ?? '', b.iconImageId ?? 0, b.enabled === false ? 0 : 1,
    iso(b.created), iso(b.updated), s.awardedCount ?? 0, s.pastDayAwardedCount ?? 0, s.winRatePercentage ?? 0, 0,
  ];
}

// Walks EVERY page of a universe's badge list (limit=100) until the API returns no cursor.
// A page cap exists only as a loop guard; reaching it throws, so the game is reported as failed (never silently truncated).
export async function crawlBadges({ http, cfg, universeId }) {
  const rows = [];
  const ids = new Set();
  const cursors = new Set();
  let cursor = null, pages = 0, dupes = 0;
  for (;;) {
    const q = new URLSearchParams({ limit: '100', sortOrder: 'Asc' });
    if (cursor) q.set('cursor', cursor);
    const j = await http.getJson(`${cfg.baseBadges}/v1/universes/${universeId}/badges?${q}`);
    if (!Array.isArray(j.data)) throw new Error('badges response had no data array');
    pages++;
    for (const b of j.data) {
      if (ids.has(b.id)) { dupes++; continue; }
      ids.add(b.id);
      rows.push(toRow(b));
    }
    cursor = j.nextPageCursor || null;
    if (!cursor) return { rows, pages, reachedEnd: true, dupes };
    if (cursors.has(cursor)) throw new Error(`pagination cursor repeated after ${pages} pages`);
    cursors.add(cursor);
    if (pages >= cfg.maxPagesPerGame) throw new Error(`loop guard: ${pages} pages without reaching the end`);
  }
}
