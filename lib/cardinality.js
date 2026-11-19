'use strict';

// PRM-CARD-1, PRM-CARD-2, PRM-CARD-4: per-metric series limit (existing series keep updating) and optional
// label allowlists. PRM-CARD-3 (dropped counter, yellow status) lives in registry.js and nodes/prometheus.js.

const DEFAULT_MAX_SERIES = 1000;
const OTHER = 'other';

function seriesKey(labelNames, labels) {
  // Unit separator cannot appear in a valid label name and is escaped in values by JSON.
  return JSON.stringify(labelNames.map((name) => labels[name]));
}

/**
 * @param {{ labelNames: string[], maxSeries?: number, allowlist?: Record<string, string[]>, onDrop?: () => void }} options
 */
function createCardinalityGuard({ labelNames, maxSeries = DEFAULT_MAX_SERIES, allowlist = {}, onDrop = () => {} }) {
  const known = new Set();
  let limit = normalizeLimit(maxSeries);
  let allowed = normalizeAllowlist(allowlist);
  let dropped = 0;

  return {
    /**
     * Returns the labels to write, or null when the series must be dropped.
     * @param {Record<string, string>} labels
     */
    admit(labels) {
      const effective = {};
      for (const name of labelNames) {
        const value = labels[name];
        const values = allowed.get(name);
        effective[name] = values && !values.has(value) ? OTHER : value;
      }
      const key = seriesKey(labelNames, effective);
      if (known.has(key)) return effective;
      if (known.size >= limit) {
        dropped += 1;
        onDrop();
        return null;
      }
      known.add(key);
      return effective;
    },
    /** Applies new limits from a redeployed config node without resetting existing series (PRM-REG-3). */
    update({ maxSeries: nextMax = DEFAULT_MAX_SERIES, allowlist: nextAllowlist = {} } = {}) {
      limit = normalizeLimit(nextMax);
      allowed = normalizeAllowlist(nextAllowlist);
    },
    get size() { return known.size; },
    get dropped() { return dropped; },
    get limit() { return limit; }
  };
}

function normalizeLimit(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) return DEFAULT_MAX_SERIES;
  return number;
}

function normalizeAllowlist(allowlist) {
  const map = new Map();
  for (const [name, values] of Object.entries(allowlist || {})) {
    if (!Array.isArray(values) || values.length === 0) continue;
    map.set(name, new Set(values.map(String)));
  }
  return map;
}

module.exports = { createCardinalityGuard, DEFAULT_MAX_SERIES, OTHER };
