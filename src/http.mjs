import { setTimeout as sleep } from 'node:timers/promises';

export class HttpError extends Error {
  constructor(message, { status, permanent, url } = {}) {
    super(message);
    this.status = status;
    this.permanent = !!permanent;
    this.url = url;
  }
}

const parseRetryAfter = (v) => {
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.max(0, s) * 1000;
  const d = Date.parse(v);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
};

// JSON GET client: global request spacing shared by all workers, adaptive slow-down on HTTP 429,
// exponential backoff with jitter on 5xx/timeouts/network errors, Retry-After honoured.
// 4xx other than 408/429 are permanent and are thrown immediately (never retried, never swallowed).
export class Http {
  constructor(cfg, { fetchImpl = globalThis.fetch, log = () => {} } = {}) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.interval = cfg.minIntervalMs;
    this.nextSlot = 0;
    this.okStreak = 0;
    this.stats = { requests: 0, retries: 0, rateLimited: 0, failures: 0 };
  }

  async gate() {
    const now = Date.now();
    const at = Math.max(now, this.nextSlot);
    this.nextSlot = at + this.interval;
    if (at > now) await sleep(at - now);
  }

  onOk() {
    if (++this.okStreak >= 20) {
      this.okStreak = 0;
      this.interval = Math.max(this.cfg.minIntervalMs, Math.floor(this.interval * 0.8));
    }
  }

  onRateLimited(retryAfterMs) {
    this.okStreak = 0;
    this.stats.rateLimited++;
    this.interval = Math.min(this.cfg.maxIntervalMs, Math.max(this.interval * 2, this.cfg.minIntervalMs));
    if (retryAfterMs != null) this.nextSlot = Math.max(this.nextSlot, Date.now() + retryAfterMs);
  }

  backoff(attempt) {
    const base = Math.min(60000, this.cfg.backoffBaseMs * 2 ** (attempt - 1));
    return Math.floor(base * (0.5 + Math.random() * 0.5));
  }

  async getJson(url) {
    let last;
    for (let attempt = 1; attempt <= this.cfg.maxAttempts; attempt++) {
      await this.gate();
      this.stats.requests++;
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), this.cfg.timeoutMs);
        let res;
        try {
          res = await this.fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'wrap-badge-db/1.0 (+github actions)' }, signal: ctl.signal });
        } finally {
          clearTimeout(timer);
        }
        if (res.status === 200) {
          const text = await res.text();
          let json;
          try { json = JSON.parse(text); } catch { throw new HttpError('response was not valid JSON', { status: 200, url }); }
          this.onOk();
          return json;
        }
        if (res.status === 429) {
          this.onRateLimited(parseRetryAfter(res.headers.get('retry-after')));
          last = new HttpError('HTTP 429 (rate limited)', { status: 429, url });
          this.stats.retries++;
          continue; // the gate now waits for Retry-After
        }
        if (res.status >= 500 || res.status === 408) {
          last = new HttpError(`HTTP ${res.status}`, { status: res.status, url });
          this.stats.retries++;
          await sleep(this.backoff(attempt));
          continue;
        }
        throw new HttpError(`HTTP ${res.status}`, { status: res.status, permanent: true, url });
      } catch (e) {
        if (e instanceof HttpError && e.permanent) { this.stats.failures++; throw e; }
        last = e instanceof HttpError ? e : new HttpError(`network/timeout: ${e.name}: ${e.message}`, { url });
        this.stats.retries++;
        if (attempt < this.cfg.maxAttempts) await sleep(this.backoff(attempt));
      }
    }
    this.stats.failures++;
    throw new HttpError(`gave up after ${this.cfg.maxAttempts} attempts: ${last?.message}`, { status: last?.status, url });
  }
}
