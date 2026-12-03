// Maps the New Scan "intensity" choice to per-scan config overrides. This is the
// user-facing throttle, and it is the ONLY thing that turns the governor's rate +
// delay on. Three tiers:
//   - Balanced  (default): today's behavior — no added latency, nuclei at 50/s.
//   - Stealth:   slows the whole raw-http surface AND nuclei/naabu, for a fragile
//                or WAF'd target.
//   - Aggressive: opens concurrency up and widens a couple of confirm caps +
//                 content extensions, for a large, resilient target (explicit opt-in).
//
// rate_limit here drives nuclei/naabu (which read config.rate_limit). The raw-http
// governor is driven separately by __governorThrottle so Balanced can keep nuclei
// at 50/s while adding NO request spacing (rate_limit 0 = unlimited spacing).

const TIERS = {
  stealth: {
    label: 'Stealth',
    rate_limit: 15,
    concurrency: 5,
    __governorThrottle: { rate_limit: 10, concurrency: 5, delay: 300 },
  },
  balanced: {
    label: 'Balanced',
    rate_limit: 50,
    concurrency: 20,
    __governorThrottle: { rate_limit: 0, concurrency: 20, delay: 0 },
  },
  aggressive: {
    label: 'Aggressive',
    rate_limit: 150,
    concurrency: 40,
    __governorThrottle: { rate_limit: 0, concurrency: 40, delay: 0 },
    // Large-target coverage, opt-in only (these raise request volume, so they are
    // deliberately NOT in the global defaults — see the discovery-caps commit).
    content_extensions: '.php,.bak,.json,.zip,.sql,.env,.old,.git,.config,.yml',
    sqli_max_urls: 60,
    ssti_max_urls: 60,
    lfi_max_urls: 60,
    ssrf_max_urls: 60,
  },
};

// Returns config overrides for a tier, or null for an unknown/omitted value (so
// a scan with no intensity keeps today's defaults).
function intensityToOverrides(tier) {
  const t = TIERS[String(tier || '').toLowerCase()];
  if (!t) return null;
  const { label, ...overrides } = t;
  return { __tier: label, ...overrides };
}

function listTiers() {
  return Object.keys(TIERS).map((key) => ({ key, label: TIERS[key].label }));
}

module.exports = { TIERS, intensityToOverrides, listTiers };
