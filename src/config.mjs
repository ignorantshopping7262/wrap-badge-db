const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

export const SCHEMA = 1;

// Every value can be overridden with an environment variable (see README).
export function loadConfig(env = process.env, over = {}) {
  return {
    target: num(env.TARGET_GAMES, 2500),
    shardCount: num(env.SHARD_COUNT, 64),
    baseExplore: env.ROBLOX_EXPLORE_BASE || 'https://apis.roblox.com/explore-api',
    baseGames: env.ROBLOX_GAMES_BASE || 'https://games.roblox.com',
    baseBadges: env.ROBLOX_BADGES_BASE || 'https://badges.roblox.com',
    baseUniverses: env.ROBLOX_UNIVERSES_BASE || 'https://apis.roblox.com/universes',
    rolimonsUrl: env.ROLIMONS_URL || 'https://api.rolimons.com/games/v1/gamelist',
    // Sorts are visited in this order; a game's rank is its position in the merged list.
    sortIds: (env.DISCOVERY_SORTS || 'top-playing-now,top-trending,most-engaging,top-revisited,up-and-coming')
      .split(',').map((s) => s.trim()).filter(Boolean),
    useRolimons: env.DISCOVERY_ROLIMONS || 'fallback', // always | fallback | never
    concurrency: num(env.CONCURRENCY, 4),
    minIntervalMs: num(env.MIN_INTERVAL_MS, 250),
    maxIntervalMs: num(env.MAX_INTERVAL_MS, 10000),
    maxAttempts: num(env.MAX_ATTEMPTS, 6),
    backoffBaseMs: num(env.BACKOFF_BASE_MS, 1000),
    timeoutMs: num(env.REQUEST_TIMEOUT_MS, 30000),
    budgetMinutes: num(env.BUDGET_MINUTES, 300),
    retainDroppedDays: num(env.RETAIN_DROPPED_DAYS, 90),
    resumeMaxAgeHours: num(env.RESUME_MAX_AGE_HOURS, 48),
    checkpointEveryGames: num(env.CHECKPOINT_EVERY_GAMES, 25),
    detailCap: num(env.CHANGELOG_DETAIL_CAP, 2000),
    changelogKeep: num(env.CHANGELOG_KEEP, 60),
    // Pure loop guard (a cursor that never ends). Hitting it is reported as a FAILURE, never silently accepted.
    maxPagesPerGame: num(env.MAX_PAGES_PER_GAME, 5000),
    ...over,
  };
}
