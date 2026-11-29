import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMock } from './mock-server.mjs';
import { run } from '../src/generate.mjs';
import { loadPrev } from '../src/assemble.mjs';
import { loadConfig } from '../src/config.mjs';
import { verify } from '../src/verify.mjs';

const results = [];
const test = async (name, fn) => {
  try { await fn(); results.push([name, 'PASS']); console.log('PASS', name); }
  catch (e) { results.push([name, 'FAIL']); console.log('FAIL', name, '\n', e.stack); }
};
const quiet = () => {};
const tmp = () => mkdtempSync(join(tmpdir(), 'wrapdb-'));
const mkCfg = (mock, over = {}) => loadConfig({}, { ...mock.cfgOver, target: 60, minIntervalMs: 0, backoffBaseMs: 2, shardCount: 8, sortIds: ['top-playing-now', 'top-trending'], useRolimons: 'never', concurrency: 4, ...over });
const readManifest = (d) => JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'));
const readShardGames = (d) => readManifest(d).shards.flatMap((s) => JSON.parse(readFileSync(join(d, s.f), 'utf8')).games);

await test('1. full crawl: pagination to the end, boundary pages, empty game, counts exact', async () => {
  const mock = await createMock({ universes: 75 });
  mock.faults.boundaryPage.add(1006);
  const d = tmp();
  const r = await run(mkCfg(mock), { out: join(d, 'out'), stateDir: join(d, 'state'), prevDir: null, log: quiet });
  assert.equal(r.code, 0);
  const m = readManifest(join(d, 'out'));
  assert.equal(m.topGames, 60);
  const games = readShardGames(join(d, 'out'));
  const byId = new Map(games.map((g) => [g.u, g]));
  assert.equal(byId.get(1005).b.length, 250);           // 3 pages
  assert.equal(byId.get(1005).pg, 3);
  assert.equal(byId.get(1006).b.length, 100);           // exactly one full page + empty trailing page
  assert.equal(byId.get(1007).b.length, 0);             // game with no badges
  assert.ok(games.every((g) => g.pe === 1), 'every game paginated to end');
  const sample = byId.get(1005);
  assert.equal(sample.pl, mock.world.games.get(1005).playing);
  assert.equal(sample.up, 1704067200, 'updated is stored in Unix seconds');
  assert.equal(sample.cn, 'Dev');
  assert.equal(sample.ci, 7);
  assert.equal(sample.v, mock.world.games.get(1005).visits);
  assert.equal(Object.hasOwn(sample, 'vis'), false);
  const expected = [...mock.world.games.values()].filter((g) => g.id < 1060).reduce((n, g) => n + g.badges.length, 0);
  assert.equal(m.totalBadges, expected);
  assert.equal(m.shards.length > 1, true);
  const v = verify(join(d, 'out'), quiet);
  assert.ok(v.ok, JSON.stringify(v.summary.errors));
  await mock.close();
});

await test('game statistics keep zero values, omit invalid values, and migrate legacy vis', async () => {
  const mock = await createMock({ universes: 75 });
  const zero = mock.world.games.get(1000);
  Object.assign(zero, { playing: 0, visits: 0, updated: '2024-01-01T00:00:00.999Z' });
  zero.creator = { id: 0, name: 'Zero' };
  const invalid = mock.world.games.get(1001);
  Object.assign(invalid, { playing: -1, visits: null, updated: 'invalid-date' });
  invalid.creator = { id: 'bad', name: '' };
  const d = tmp();
  const cfg = mkCfg(mock);
  await run(cfg, { out: join(d, 'old'), stateDir: join(d, 's1'), prevDir: null, log: quiet });
  const oldManifest = readManifest(join(d, 'old'));
  const oldShard = oldManifest.shards.find((s) => JSON.parse(readFileSync(join(d, 'old', s.f), 'utf8')).games.some((g) => g.u === 1000));
  const oldPath = join(d, 'old', oldShard.f);
  const oldData = JSON.parse(readFileSync(oldPath, 'utf8'));
  const oldGame = oldData.games.find((g) => g.u === 1000);
  oldGame.vis = oldGame.v;
  delete oldGame.v;
  writeFileSync(oldPath, JSON.stringify(oldData));
  assert.equal(loadPrev(join(d, 'old')).games.get(1000).v, 0, 'legacy zero visits migrate to v');
  await run(cfg, { out: join(d, 'new'), stateDir: join(d, 's2'), prevDir: join(d, 'old'), log: quiet });
  const byId = new Map(readShardGames(join(d, 'new')).map((g) => [g.u, g]));
  assert.equal(byId.get(1000).pl, 0);
  assert.equal(byId.get(1000).up, 1704067200);
  assert.equal(byId.get(1000).cn, 'Zero');
  assert.equal(byId.get(1000).ci, 0);
  assert.equal(byId.get(1000).v, 0);
  assert.equal(Object.hasOwn(byId.get(1000), 'vis'), false);
  for (const key of ['pl', 'up', 'cn', 'ci', 'v']) assert.equal(Object.hasOwn(byId.get(1001), key), false, `${key} omitted when invalid`);
  await mock.close();
});

await test('2. 500 / 429 are retried; a permanently dead game is reported, replaced by the next candidate, exit code 3', async () => {
  const mock = await createMock({ universes: 75 });
  mock.faults.flaky.add(1010); mock.faults.ratelimit.add(1011); mock.faults.dead.add(1012);
  const d = tmp();
  const r = await run(mkCfg(mock), { out: join(d, 'out'), stateDir: join(d, 'state'), prevDir: null, log: quiet });
  assert.equal(r.code, 3);
  const m = readManifest(join(d, 'out'));
  assert.equal(m.topGames, 60, 'dead game replaced from reserve candidates');
  assert.equal(m.failedGames.length, 1);
  assert.equal(m.failedGames[0].u, 1012);
  assert.equal(m.failedGames[0].status, 404);
  const ids = new Set(readShardGames(join(d, 'out')).map((g) => g.u));
  assert.ok(ids.has(1010) && ids.has(1011) && !ids.has(1012));
  assert.ok(m.http.retries >= 2 && m.http.rateLimited >= 1);
  await mock.close();
});

await test('3. interruption saves state, publishes nothing, and resume does not refetch finished games', async () => {
  const mock = await createMock({ universes: 75 });
  const d = tmp();
  const control = { stop: false };
  let badgeCalls = 0;
  const fetchImpl = async (url, o) => { if (String(url).includes('/badges/')) { badgeCalls++; if (badgeCalls === 25) control.stop = true; } return fetch(url, o); };
  const r1 = await run(mkCfg(mock), { out: join(d, 'out'), stateDir: join(d, 'state'), prevDir: null, log: quiet, fetchImpl, control });
  assert.equal(r1.code, 4);
  assert.equal(existsSync(join(d, 'out', 'manifest.json')), false, 'nothing published on partial run');
  const st = JSON.parse(readFileSync(join(d, 'state', 'crawl-state.json'), 'utf8'));
  const doneBefore = Object.keys(st.crawled).map(Number);
  assert.ok(doneBefore.length > 5 && doneBefore.length < 60, `partial progress saved (${doneBefore.length})`);
  const callsBefore = new Map(mock.hits.badges);
  const r2 = await run(mkCfg(mock), { out: join(d, 'out'), stateDir: join(d, 'state'), prevDir: null, log: quiet });
  assert.equal(r2.code, 0);
  for (const u of doneBefore) assert.equal(mock.hits.badges.get(u), callsBefore.get(u), `game ${u} was not re-crawled`);
  assert.equal(readManifest(join(d, 'out')).topGames, 60);
  await mock.close();
});

await test('4. change detection: added/removed/disabled/changed badges, games entering/leaving, retention', async () => {
  const mock = await createMock({ universes: 75 });
  const d = tmp();
  const cfg = mkCfg(mock);
  await run(cfg, { out: join(d, 'out1'), stateDir: join(d, 's1'), prevDir: null, log: quiet });
  const m1 = readManifest(join(d, 'out1'));
  const fs1 = new Map(readShardGames(join(d, 'out1')).flatMap((g) => g.b.map((r) => [r[0], r[10]])));
  // mutate the world
  const g1005 = mock.world.games.get(1005);
  const base = g1005.badges.length;
  g1005.badges.push({ ...g1005.badges[0], id: 999001, name: 'Brand new' }, { ...g1005.badges[0], id: 999002, name: 'Brand new 2' });
  const removed = g1005.badges.splice(1, 1)[0];
  mock.world.games.get(1002).badges[0].enabled = false;
  mock.world.games.get(1003).badges[0].name = 'Renamed!';
  mock.world.games.get(1003).badges[1].description = 'new description';
  mock.world.sorts['top-playing-now'] = mock.world.sorts['top-playing-now'].filter((u) => u !== 1020); // game 1020 leaves the list
  mock.world.mk(5000); mock.world.sorts['top-playing-now'].splice(3, 0, 5000);                       // brand-new game enters at rank 4
  await new Promise((r) => setTimeout(r, 1100)); // generatedAt is in seconds: make sure run 2 is strictly later
  const r2 = await run(cfg, { out: join(d, 'out2'), stateDir: join(d, 's2'), prevDir: join(d, 'out1'), log: quiet });
  assert.equal(r2.code, 0);
  const c = readManifest(join(d, 'out2')).changes;
  assert.equal(c.badgesAdded, 2);
  assert.equal(c.badgesRemoved, 1);
  assert.equal(c.badgesDisabled, 1);
  assert.equal(c.badgesChanged, 2);
  assert.equal(c.gamesAdded, 1);
  assert.equal(c.badgesAddedInNewGames, mock.world.games.get(5000).badges.length);
  // top list is a sliding window of 60: adding one game at rank 4 and removing 1020 shifts the last candidate in/out
  assert.ok(c.gamesLeftTop >= 1);
  const games2 = new Map(readShardGames(join(d, 'out2')).map((g) => [g.u, g]));
  assert.equal(games2.get(1020).top, 0, 'dropped game is retained, flagged top=0');
  assert.ok(games2.get(1020).left > 0);
  assert.equal(games2.get(5000).top, 1);
  assert.equal(games2.get(5000).rk, 4);
  // firstSeen: old badges keep their original timestamp, new ones get the new run's timestamp
  const b2 = new Map(games2.get(1005).b.map((r) => [r[0], r]));
  assert.equal(b2.get(999001)[10], readManifest(join(d, 'out2')).generatedAt);
  assert.equal(b2.get(1005001)[10], fs1.get(1005001));
  assert.ok(readManifest(join(d, 'out2')).generatedAt > m1.generatedAt);
  assert.equal(b2.has(removed.id), false);
  assert.equal(games2.get(1005).b.length, base + 1);
  const changelog = JSON.parse(readFileSync(join(d, 'out2', 'changelog.json'), 'utf8'));
  assert.equal(changelog.length, 2);
  // idsHash changes only for shards whose badge IDs changed
  const s1 = new Map(m1.shards.map((s) => [s.f, s.ih])), s2 = readManifest(join(d, 'out2')).shards;
  const changedShards = s2.filter((s) => s1.get(s.f) !== s.ih).length;
  assert.ok(changedShards >= 1 && changedShards < s2.length, `only some shards changed ids (${changedShards}/${s2.length})`);
  await mock.close();
});

await test('5. fewer games than target is reported as shortfall (exit 3), never hidden', async () => {
  const mock = await createMock({ universes: 75 });
  const d = tmp();
  const r = await run(mkCfg(mock, { target: 100 }), { out: join(d, 'out'), stateDir: join(d, 'state'), prevDir: null, log: quiet });
  assert.equal(r.code, 3);
  const m = readManifest(join(d, 'out'));
  assert.equal(m.topGames, 75);
  assert.equal(m.shortfall, 25);
  assert.ok(m.discovery.length >= 1 && m.discovery[0].reachedEnd);
  await mock.close();
});

await test('6. verifier rejects a tampered shard', async () => {
  const mock = await createMock({ universes: 75 });
  const d = tmp();
  await run(mkCfg(mock), { out: join(d, 'out'), stateDir: join(d, 'state'), prevDir: null, log: quiet });
  const m = readManifest(join(d, 'out'));
  const p = join(d, 'out', m.shards[0].f);
  writeFileSync(p, readFileSync(p, 'utf8').replace('Badge', 'Bxdge'));
  assert.equal(verify(join(d, 'out'), quiet).ok, false);
  await mock.close();
});

const failed = results.filter((r) => r[1] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
