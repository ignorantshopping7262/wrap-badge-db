import http from 'node:http';

// A fake Roblox: explore-api (sorts), games API, badges API (cursor pagination), with fault injection and live mutation.
export function createMock({ universes = 75, badgeCount = (u) => 1 + (u % 7) * 13 } = {}) {
  const world = { games: new Map(), sorts: { 'top-playing-now': [], 'top-trending': [] } };
  const hits = { badges: new Map(), all: 0 };
  const faults = { flaky: new Set(), ratelimit: new Set(), dead: new Set(), boundaryPage: new Set() };
  const seenOnce = new Set();
  const mk = (u) => {
    const n = u === 1005 ? 250 : u === 1006 ? 100 : u === 1007 ? 0 : badgeCount(u);
    const badges = Array.from({ length: n }, (_, i) => ({
      id: u * 1000 + i + 1, name: `Badge ${u}-${i + 1}`, description: `desc ${i}`, displayName: `Badge ${u}-${i + 1}`, enabled: true,
      iconImageId: 5000 + i, created: '2020-01-01T00:00:00.000Z', updated: '2021-01-01T00:00:00.000Z',
      statistics: { pastDayAwardedCount: i, awardedCount: 1000 - i, winRatePercentage: 0.01 * i },
    }));
    world.games.set(u, { id: u, name: `Game ${u}`, rootPlaceId: u + 5, genre: 'Adventure', genre_l1: 'Action', genre_l2: 'RPG', created: '2019-05-05T00:00:00Z', updated: '2024-01-01T00:00:00Z', visits: u * 100, favoritedCount: u, playing: 1000 - (u % 1000), maxPlayers: 20, creator: { id: 7, name: 'Dev', type: 'User', hasVerifiedBadge: false }, badges });
  };
  for (let i = 0; i < universes; i++) { const u = 1000 + i; mk(u); world.sorts['top-playing-now'].push(u); }
  world.mk = mk;

  const server = http.createServer((req, res) => {
    hits.all++;
    const url = new URL(req.url, 'http://x');
    const send = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    let m;
    if (url.pathname === '/explore-api/v1/get-sort-content') {
      const list = world.sorts[url.searchParams.get('sortId')] || [];
      const off = Number((url.searchParams.get('cursor') || 'o:0').split(':')[1]);
      const page = list.slice(off, off + 40);
      return send(200, { games: page.map((u) => ({ universeId: u, name: `Game ${u}` })), nextPageCursor: off + 40 < list.length ? `o:${off + 40}` : null });
    }
    if (url.pathname === '/games/v1/games') {
      const ids = url.searchParams.get('universeIds').split(',').map(Number);
      return send(200, { data: ids.filter((u) => world.games.has(u)).map((u) => { const { badges, ...g } = world.games.get(u); return g; }) });
    }
    if ((m = url.pathname.match(/^\/badges\/v1\/universes\/(\d+)\/badges$/))) {
      const u = Number(m[1]);
      hits.badges.set(u, (hits.badges.get(u) || 0) + 1);
      if (faults.dead.has(u)) return send(404, { errors: [{ code: 2, message: 'gone' }] });
      if (faults.flaky.has(u) && !seenOnce.has('f' + u)) { seenOnce.add('f' + u); return send(500, 'boom'); }
      if (faults.ratelimit.has(u) && !seenOnce.has('r' + u)) { seenOnce.add('r' + u); return send(429, '{}', { 'retry-after': '0' }); }
      const g = world.games.get(u);
      if (!g) return send(404, {});
      const limit = Number(url.searchParams.get('limit')), off = Number((url.searchParams.get('cursor') || 'c:0').split(':')[1]);
      const data = g.badges.slice(off, off + limit);
      let next = off + limit < g.badges.length ? `c:${off + limit}` : null;
      if (!next && faults.boundaryPage.has(u) && off + limit === g.badges.length) next = `c:${off + limit}`; // API that offers one more (empty) page
      return send(200, { previousPageCursor: null, nextPageCursor: next, data });
    }
    send(404, {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, world, hits, faults, close: () => new Promise((r) => server.close(r)), cfgOver: { baseExplore: `${base}/explore-api`, baseGames: `${base}/games`, baseBadges: `${base}/badges`, baseUniverses: `${base}/universes` } });
  }));
}
