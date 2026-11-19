'use strict';

const os = require('node:os');

// PRM-DEF-1, PRM-DEF-2, PRM-DEF-3: process/runtime metrics collected into a registry separate from user metrics, so an
// exporter can switch them off, change the prefix or the legacy host label without touching user series.
//
// prom-client's default metrics install PerformanceObservers that are never disconnected, so one
// registry is created per (prefix, hostLabel) and reused for the life of the process.

const cache = new Map();

function hostName() {
  return process.env.HOSTNAME || os.hostname() || 'unknown';
}

/**
 * @param {{ promClient: typeof import('prom-client'), prefix: string, hostLabel: boolean, deployCount: () => number }} options
 */
function defaultMetricsRegistry({ promClient, prefix, hostLabel, deployCount }) {
  const key = JSON.stringify([prefix, hostLabel]);
  const cached = cache.get(key);
  if (cached) {
    cached.deployCount = deployCount;
    return cached.registry;
  }
  const registry = new promClient.Registry();
  const entry = { registry, deployCount };
  const labels = hostLabel ? { host: hostName() } : undefined;
  promClient.collectDefaultMetrics({ register: registry, prefix, ...(labels ? { labels } : {}) });
  new promClient.Counter({
    name: `${prefix}flows_deploy_total`,
    help: 'Node-RED flow starts (startup and every deploy) since the process started.',
    labelNames: hostLabel ? ['host'] : [],
    registers: [registry],
    collect() {
      this.reset();
      const count = entry.deployCount();
      if (hostLabel) this.inc({ host: hostName() }, count);
      else if (count > 0) this.inc(count);
    }
  });
  cache.set(key, entry);
  return registry;
}

function clearCache() {
  cache.clear();
}

module.exports = { defaultMetricsRegistry, hostName, clearCache };
