// Per-scan request governor — the ONE place raw-http throttling lives.
//
// Why this exists: the flat `fetch` calls scattered across the modules ignore
// config.rate_limit / concurrency / delay entirely (only nuclei + naabu read a
// rate). So a "Stealth" tier, the agentic tune_scan tool, or the adaptive
// block-sensor had nothing to pull on. The governor is that lever: it bounds the
// number of concurrent in-flight requests and spaces request *starts*, so the
// whole raw-http surface can actually be slowed for a fragile target or a WAF.
//
// It lives on config.__governor. config is per-scan (engine.startScan builds a
// fresh one each time), so the governor never leaks between concurrent scans —
// unlike a process-global fetch monkeypatch would.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Governor {
  constructor(opts = {}) {
    this.maxConcurrent = null;
    this._rate = null;   // requests/sec cap (0 = unlimited)
    this._delay = null;  // explicit extra inter-request delay (ms)
    this.apply(opts);
    this.active = 0;     // in-flight + granted-but-not-yet-running
    this.waiters = [];   // resolve()s for callers parked on a full semaphore
    this.lastStart = 0;  // timestamp the last request was cleared to start
    this.sensor = null;  // set by the block-sensor (Part 0.B)
  }

  // Live-tunable and partial: a tier sets all three at setup, tune_scan or the
  // sensor may change just one mid-scan. Unspecified fields keep their value.
  apply({ rate_limit, concurrency, delay } = {}) {
    if (concurrency != null) this.maxConcurrent = Math.max(1, parseInt(concurrency, 10) || 1);
    if (rate_limit != null) this._rate = Math.max(0, Number(rate_limit) || 0);
    if (delay != null) this._delay = Math.max(0, parseInt(delay, 10) || 0);
    if (this.maxConcurrent == null) this.maxConcurrent = 20;
    if (this._rate == null) this._rate = 0;
    if (this._delay == null) this._delay = 0;
    const rateIntervalMs = this._rate > 0 ? 1000 / this._rate : 0;
    // Effective spacing between request starts = the stricter of rate and delay.
    this.minIntervalMs = Math.max(rateIntervalMs, this._delay);
    this._grant(); // a capacity increase (e.g. -> Aggressive) must wake parked callers
  }

  // Hand free slots to parked callers. A granted waiter keeps the slot it was
  // handed (active is NOT decremented on its behalf), so capacity is conserved.
  _grant() {
    while (this.active < this.maxConcurrent && this.waiters.length) {
      this.active++;
      const next = this.waiters.shift();
      next();
    }
  }

  async acquire() {
    if (this.active < this.maxConcurrent) {
      this.active++;
    } else {
      await new Promise((resolve) => this.waiters.push(resolve)); // _grant() increments active for us
    }
    // Rate/delay spacing between request starts. lastStart advances by exactly
    // one interval per cleared request, so starts are serialized to <= rate/sec
    // regardless of how many slots are free.
    if (this.minIntervalMs > 0) {
      const now = Date.now();
      const earliest = Math.max(now, this.lastStart + this.minIntervalMs);
      this.lastStart = earliest;
      const wait = earliest - now;
      if (wait > 0) await sleep(wait);
    }
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    this._grant();
  }

  snapshot() {
    return { maxConcurrent: this.maxConcurrent, rate: this._rate, delay: this._delay, active: this.active, queued: this.waiters.length };
  }
}

// Throttled fetch. `this`-independent: pass the scan config and it finds the
// governor on it. With no governor (tests, or a caller outside a scan) it is a
// plain fetch, so it is always safe to use.
async function govFetch(config, url, opts) {
  const gov = config && config.__governor;
  if (!gov) return fetch(url, opts);
  await gov.acquire();
  try {
    const res = await fetch(url, opts);
    if (gov.sensor) { try { gov.sensor.observe(res.status, res.headers); } catch { /* sensor must never break a scan */ } }
    return res;
  } catch (e) {
    if (gov.sensor) { try { gov.sensor.observeError(e); } catch { /* ignore */ } }
    throw e;
  } finally {
    gov.release();
  }
}

// Effective throttle params for building external-tool flags (ffuf -rate, katana
// -rl, httpx -rl, dalfox/ghauri --delay). Those tools do their own HTTP, so they
// can't go through govFetch — they read these numbers and emit their own flags.
// rate/delayMs are 0 unless a tier/sensor/tune actually throttled the scan, so at
// the default a caller emits no flags and keeps its current behavior.
function govParams(config) {
  const g = config && config.__governor;
  if (g) return { rate: g._rate || 0, concurrency: g.maxConcurrent || 20, delayMs: g._delay || 0 };
  return { rate: 0, concurrency: parseInt((config && config.concurrency), 10) || 20, delayMs: 0 };
}

module.exports = { Governor, govFetch, govParams, sleep };
