'use strict';

const kit = require('@redkern/node-red-kit');
const promClient = require('prom-client');
const { createMetricRegistry } = require('./registry.js');
const { createReceiver } = require('./receiver.js');
const { defaultMetricsRegistry } = require('./default-metrics.js');

// One palette context per Node-RED runtime, kept in the module closure (PRM-REG-1, PRM-EXP-3).

const DEFAULT_PORT = 9550;
const SETTINGS_TYPE = 'redkern-prom-exporter';
const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
// Admin routes reject the 0.0.4 media type in kit 1.1.0 (KIT-HTTP facade); Prometheus parses plain
// text/plain as the 0.0.4 text format, so the httpAdmin mode answers with it (docs/spec.md, Deviations).
const ADMIN_CONTENT_TYPE = 'text/plain; charset=utf-8';

const palettes = new WeakMap();

function getPalette(RED) {
  let palette = palettes.get(RED);
  if (palette) return palette;
  palette = createPalette(RED);
  palettes.set(RED, palette);
  return palette;
}

function createPalette(RED) {
  const rk = kit.init(RED, {
    domain: 'prom',
    settingsType: SETTINGS_TYPE,
    params: {
      host: { type: 'str', default: '0.0.0.0' }
    },
    secrets: { metrics: { required: false } }
  });
  const log = rk.plugin({ id: 'palette' }).log;
  const warned = new Set();
  const warn = (key, message) => log.warn(message, { key });
  const warnOnce = (key, message) => {
    if (warned.has(key)) return;
    if (warned.size > 1024) warned.clear();
    warned.add(key);
    log.warn(message, { key });
  };

  const port = resolvePort(RED);
  if (!port.ok) log.error(port.message, { key: 'INTERNAL_PORT_INVALID' });
  const envToken = resolveEnvToken(RED);

  const metrics = createMetricRegistry({ promClient, warn });
  const receiver = createReceiver({ RED, warn, warnOnce });
  let deployCount = 0;
  let exporter;

  const onFlowsStarted = () => {
    deployCount += 1;
    // PRM-REG-3: metrics whose config nodes disappeared in this deploy are removed only now, so a
    // config node that was stopped and started again keeps its series.
    metrics.sweep();
  };
  if (RED.events && typeof RED.events.on === 'function') RED.events.on('flows:started', onFlowsStarted);
  if (rk.enabled) receiver.start();

  async function render() {
    const texts = [];
    const options = exporter?.options;
    if (options?.defaultMetrics) {
      const registry = defaultMetricsRegistry({
        promClient,
        prefix: options.prefix,
        hostLabel: options.legacyHostLabel,
        deployCount: () => deployCount
      });
      texts.push(await registry.metrics());
    }
    texts.push(await metrics.metrics());
    if (options?.includeGlobalRegistry) texts.push(await promClient.register.metrics());
    return receiver.render(texts);
  }

  // Registered on first use, once per palette (PRM-EXP-3), so instances without an admin-mode exporter do not
  // log the kit's missing-adminAuth warning.
  let adminRoute;
  const getAdminRoute = () => adminRoute || (adminRoute = rk.createRouteRegistry({
    method: 'GET',
    path: '/metrics',
    permission: rk.names.permRead,
    handler: async (_request, response) => {
      if (!exporter || exporter.options.mode !== 'admin') {
        response.status(503).json({ error: 'No active exporter', code: 'NO_ACTIVE_EXPORTER' });
        return;
      }
      response.text(await render(), ADMIN_CONTENT_TYPE);
    }
  }));

  return {
    RED,
    rk,
    log,
    warn,
    warnOnce,
    metrics,
    receiver,
    get adminRoute() { return getAdminRoute(); },
    port,
    envToken,
    render,
    contentType: CONTENT_TYPE,
    get deployCount() { return deployCount; },
    /** PRM-EXP-5: one exporter per Node-RED instance. */
    claimExporter(id, options) {
      if (exporter && exporter.id !== id) return false;
      exporter = { id, options };
      return true;
    },
    releaseExporter(id) {
      if (exporter?.id === id) exporter = undefined;
    },
    get exporter() { return exporter; }
  };
}

function resolvePort(RED) {
  const raw = kit.readEnv('REDKERN_PROM_INTERNAL_PORT');
  const settings = kit.readSettings(RED, SETTINGS_TYPE, { internalPort: { type: 'int' } });
  const source = raw !== undefined && String(raw).trim() !== '' ? raw : settings.internalPort;
  const parsed = kit.parseConfig({ internalPort: source }, { internalPort: { type: 'int', min: 1, max: 65535, default: DEFAULT_PORT } });
  if (parsed.ok) return { ok: true, value: parsed.value.internalPort };
  return { ok: false, value: DEFAULT_PORT, message: 'REDKERN_PROM_INTERNAL_PORT must be an integer between 1 and 65535' };
}

function resolveEnvToken(RED) {
  const env = kit.readEnv('REDKERN_PROM_METRICS_TOKEN');
  if (typeof env === 'string' && env.trim() !== '') return env;
  const settings = kit.readSettings(RED, SETTINGS_TYPE, { metricsToken: { type: 'str' } });
  return typeof settings.metricsToken === 'string' && settings.metricsToken.trim() !== '' ? settings.metricsToken : undefined;
}

module.exports = { getPalette, DEFAULT_PORT, SETTINGS_TYPE, CONTENT_TYPE, ADMIN_CONTENT_TYPE };
