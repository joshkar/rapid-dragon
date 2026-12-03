// Adaptive block sensor — watches response statuses flowing through govFetch and,
// when the target starts rate-limiting (429 / 503 / Retry-After / cf-mitigated)
// above a threshold, backs the governor off to a stealth rate and warns. This is
// what stops a WAF from silently turning a scan into an empty "clean" result: the
// operator sees the back-off, and the scan is flagged as throttled.
//
// It only sees raw-http (modules routed through govFetch); the external binaries
// (nuclei/ffuf/httpx/dalfox/ghauri) do their own HTTP and can't feed it per
// request — they instead inherit the lowered rate the next time a command is
// built. That coarseness is a property of the architecture, not a bug.

// 429/503 are unambiguous "slow down" signals. 403/401/406 are deliberately NOT
// here: forbidden paths are normal and common during recon (bypass_403 hunts for
// them), so counting them would trip the sensor on healthy targets.
const BLOCK_STATUSES = new Set([429, 503]);

class BlockSensor {
  constructor(governor, emit) {
    this.governor = governor;
    this.emit = emit || (() => {});
    this.window = [];          // recent {t, blocked}
    this.windowMs = 12000;     // rolling 12s window
    this.minSamples = 6;       // need some traffic before judging
    this.tripRatio = 0.35;     // >=35% blocked in-window => throttled
    this.tripped = false;
    this.blockedTotal = 0;
    this.seenTotal = 0;
  }

  observe(status, headers) {
    this.seenTotal++;
    let blocked = BLOCK_STATUSES.has(status);
    if (!blocked && headers && status >= 400) {
      try {
        const g = (k) => (headers.get ? headers.get(k) : headers[k]);
        if (g('cf-mitigated') || g('retry-after')) blocked = true;
      } catch { /* ignore */ }
    }
    this._push(blocked);
  }

  // Network errors/timeouts are noisy (a dead endpoint isn't a WAF), so count them
  // as traffic but never as a block — avoids false trips on flaky hosts.
  observeError() {
    this.seenTotal++;
    this._push(false);
  }

  _push(blocked) {
    if (blocked) this.blockedTotal++;
    const now = Date.now();
    this.window.push({ t: now, blocked });
    const cut = now - this.windowMs;
    while (this.window.length && this.window[0].t < cut) this.window.shift();
    this._maybeTrip();
  }

  _maybeTrip() {
    if (this.tripped || this.window.length < this.minSamples) return;
    const blocked = this.window.filter((x) => x.blocked).length;
    if (blocked / this.window.length >= this.tripRatio) {
      this.tripped = true;
      if (this.governor) this.governor.apply({ rate_limit: 5, concurrency: 3, delay: 500 });
      this.emit('waf_throttle', 'target started returning 429/503 — backing off to a stealth rate; some checks may be throttled and results incomplete');
    }
  }

  summary() {
    return { tripped: this.tripped, blocked: this.blockedTotal, seen: this.seenTotal };
  }
}

module.exports = { BlockSensor, BLOCK_STATUSES };
