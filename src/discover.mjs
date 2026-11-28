import { randomUUID } from 'node:crypto';

// Builds the ordered candidate list (rank 1 = first). Every source reports what it fetched, whether it reached the
// end of its own list, and any error, so a short list is always visible in the manifest instead of being hidden.
export async function discover({ http, cfg, log }) {
  const order = [];
  const seen = new Set();
  const sources = [];
  const want = Math.ceil(cfg.target * 1.15);
  const add = (uid, src) => {
    const s = String(uid);
    if (!/^[1-9]\d*$/.test(s) || seen.has(s)) return false;
    seen.add(s);
    order.push({ universeId: Number(s), rank: order.length + 1, source: src });
    return true;
  };

  const sessionId = randomUUID();
  for (const sortId of cfg.sortIds) {
    if (order.length >= want) break;
    const rec = { name: `explore:${sortId}`, fetched: 0, added: 0, pages: 0, reachedEnd: false, error: null };
    try {
      let cursor = null;
      const cursors = new Set();
      for (;;) {
        const q = new URLSearchParams({ sessionId, sortId, device: 'computer', country: 'all' });
        if (cursor) q.set('cursor', cursor);
        const j = await http.getJson(`${cfg.baseExplore}/v1/get-sort-content?${q}`);
        const items = j.games || j.items || [];
        rec.pages++;
        for (const g of items) { rec.fetched++; if (add(g.universeId ?? g.id, rec.name)) rec.added++; }
        cursor = j.nextPageCursor ?? j.nextCursor ?? null;
        if (!cursor) { rec.reachedEnd = true; break; }
        if (cursors.has(cursor)) { rec.error = 'cursor repeated (loop guard)'; break; }
        cursors.add(cursor);
        if (order.length >= want) break;
      }
    } catch (e) { rec.error = e.message; }
    log(`discovery ${rec.name}: fetched=${rec.fetched} new=${rec.added} pages=${rec.pages} end=${rec.reachedEnd} err=${rec.error}`);
    sources.push(rec);
  }

  const useRol = cfg.useRolimons === 'always' || (cfg.useRolimons === 'fallback' && order.length < want);
  if (useRol) {
    const rec = { name: 'rolimons:gamelist', fetched: 0, added: 0, pages: 1, reachedEnd: false, error: null };
    try {
      const j = await http.getJson(cfg.rolimonsUrl);
      const entries = Object.entries(j.games || {}).sort((a, b) => (b[1][1] || 0) - (a[1][1] || 0));
      for (const [placeId] of entries) {
        if (order.length >= want) break;
        rec.fetched++;
        try {
          const u = await http.getJson(`${cfg.baseUniverses}/v1/places/${placeId}/universe`);
          if (u.universeId && add(u.universeId, rec.name)) rec.added++;
        } catch { rec.unresolved = (rec.unresolved || 0) + 1; }
      }
      rec.reachedEnd = order.length < want;
    } catch (e) { rec.error = e.message; }
    log(`discovery ${rec.name}: fetched=${rec.fetched} new=${rec.added} unresolved=${rec.unresolved || 0} err=${rec.error}`);
    sources.push(rec);
  }
  return { candidates: order, sources };
}
