'use strict';

const os = require('node:os');
const v8 = require('node:v8');

// PRM-DEF-1, PRM-DEF-2, PRM-DEF-3: process/runtime metrics collected into a registry separate from user metrics, so an
// exporter can switch them off, change the prefix or the host label without touching user series.
//
// The client's default metrics install PerformanceObservers that are never disconnected, so one
// registry is created per (prefix, hostLabel) and reused for the life of the process.

const cache = new Map();

function hostName() {
  return process.env.HOSTNAME || os.hostname();
}

/**
 * @param {{ promClient: typeof import('@prometheus-io/client'), prefix: string, hostLabel: boolean, deployCount: () => number }} options
 */
function defaultMetricsRegistry({
  promClient,
  prefix,
  hostLabel,
  deployCount,
  editorCommsClients = () => 0,
  editorCommsClientAge = () => 0
}) {
  const key = JSON.stringify([prefix, hostLabel]);
  const cached = cache.get(key);
  if (cached) {
    cached.deployCount = deployCount;
    cached.editorCommsClients = editorCommsClients;
    cached.editorCommsClientAge = editorCommsClientAge;
    return cached.registry;
  }
  const registry = new promClient.Registry();
  const entry = { registry, deployCount, editorCommsClients, editorCommsClientAge };
  const labels = hostLabel ? { host: hostName() } : undefined;
  const labelNames = hostLabel ? ['host'] : [];
  promClient.collectDefaultMetrics({ register: registry, prefix, ...(labels ? { labels } : {}) });
  new promClient.Gauge({
    name: `${prefix}nodejs_heap_size_limit_bytes`,
    help: 'V8 heap size limit in bytes.',
    labelNames,
    registers: [registry],
    collect() {
      if (hostLabel) this.set({ host: hostName() }, v8.getHeapStatistics().heap_size_limit);
      else this.set(v8.getHeapStatistics().heap_size_limit);
    }
  });
  new promClient.Gauge({
    name: `${prefix}editor_comms_clients`,
    help: 'Active Node-RED editor comms WebSocket connections.',
    labelNames,
    registers: [registry],
    collect() {
      if (hostLabel) this.set({ host: hostName() }, entry.editorCommsClients());
      else this.set(entry.editorCommsClients());
    }
  });
  new promClient.Gauge({
    name: `${prefix}editor_comms_client_age_seconds`,
    help: 'Age in seconds of the oldest active Node-RED editor comms connection.',
    labelNames,
    registers: [registry],
    collect() {
      if (hostLabel) this.set({ host: hostName() }, entry.editorCommsClientAge());
      else this.set(entry.editorCommsClientAge());
    }
  });
  new promClient.Counter({
    name: `${prefix}flows_deploy_total`,
    help: 'Node-RED flow starts (startup and every deploy) since the process started.',
    labelNames,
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
