'use strict';

const { timingSafeEqual } = require('node:crypto');
const kit = require('@redkern/node-red-kit');
const promClient = require('@prometheus-io/client');
const { createMetricRegistry } = require('./registry.js');
const { createReceiver } = require('./receiver.js');
const { defaultMetricsRegistry } = require('./default-metrics.js');
const { createWarnOnce } = require('./warn-once.js');
const { createFlowMetrics, readConfig } = require('./flow-metrics.js');

// One palette context per Node-RED runtime, kept in the module closure (PRM-REG-1, PRM-EXP-3).

const DEFAULT_PORT = 9550;
const SETTINGS_TYPE = 'redkern-prom-exporter';
const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
// Admin routes reject the 0.0.4 media type in kit 1.1.0 (KIT-HTTP facade); Prometheus parses plain
// text/plain as the 0.0.4 text format, so the httpAdmin mode answers with it (docs/spec.md, Deviations).
const ADMIN_CONTENT_TYPE = 'text/plain; charset=utf-8';

const palettes = new WeakMap();
const commsClientTrackers = new WeakMap();

function getPalette(RED) {
  let palette = palettes.get(RED);
  if (palette) return palette;
  palette = createPalette(RED);
  palettes.set(RED, palette);
  return palette;
}

function trackEditorCommsClients(events) {
  let tracker = commsClientTrackers.get(events);
  if (tracker) return tracker;
  tracker = {
    connections: new Map(),
    get count() {
      return this.connections.size;
    },
    get oldestAgeSeconds() {
      const now = Date.now();
      let oldest = 0;
      for (const connectedAt of this.connections.values()) {
        oldest = Math.max(oldest, (now - connectedAt) / 1000);
      }
      return oldest;
    }
  };
  events.on('comms:connection-added', ({ session }) => { tracker.connections.set(session, Date.now()); });
  events.on('comms:connection-removed', ({ session }) => { tracker.connections.delete(session); });
  commsClientTrackers.set(events, tracker);
  return tracker;
}

function createPalette(RED) {
  let deployCount = 0;
  const editorComms = trackEditorCommsClients(RED.events);
  let exporter;
  let activeNodes = 0;

  // PRM-EXP-1, PRM-EXP-4: the dedicated port is the kit internal server (createInternalServer). Its
  // /metrics route has its own token class "metrics" (KIT-HTTP-6). Kit requires a declared route token at
  // init, so the listener is declared only when REDKERN_PROM_METRICS_TOKEN (or the matching setting) is
  // present; without it the palette still works and the admin API mode stays available.
  const metricsToken = readMetricsToken(RED);
  const tokenConfigured = metricsToken !== undefined;
  const rk = kit.init(RED, {
    domain: 'prom',
    settingsType: SETTINGS_TYPE,
    secrets: { metrics: { required: false } },
    // Declared so the kit listener may answer with the 0.0.4 media type; this palette never acquires a
    // source lease, it is the receiver (PRM-REG-6).
    metrics: { contentType: CONTENT_TYPE, metrics: render },
    ...(tokenConfigured ? {
      internalServer: {
        port: DEFAULT_PORT,
        routes: [{
          method: 'GET',
          path: '/metrics',
          auth: { token: 'metrics' },
          handler: async (_request, response) => response.text(await render(), CONTENT_TYPE)
        }]
      }
    } : {})
  });
  const log = rk.plugin({ id: 'palette' }).log;
  const warn = (key, message) => log.warn(message, { key });
  const warnOnce = createWarnOnce((message, meta) => log.warn(message, meta), 1024);

  const metrics = createMetricRegistry({ promClient, warn });
  const receiver = createReceiver({ RED, warn, warnOnce });
  let httpNodeEndpointInstalled = false;
  const flowConfig = readConfig(RED, kit);
  if (!flowConfig.ok) {
    log.error(`Flow metrics configuration is invalid: ${flowConfig.errors.join('; ')}`, { key: 'FLOWS_CONFIG_INVALID' });
  }
  const flowMetrics = createFlowMetrics({
    RED,
    promClient,
    log,
    warnOnce,
    hasExporter: () => Boolean(exporter),
    recordDroppedSeries: (name) => metrics.recordDroppedSeries(name),
    config: flowConfig.ok ? flowConfig.value : {
      enabled: false,
      level: 'flow',
      nodeTypes: [],
      sampleRate: 0,
      maxFlows: 1,
      exclude: new Set(),
      buckets: []
    }
  });

  const onFlowsStarted = () => {
    deployCount += 1;
    // PRM-REG-3: metrics whose config nodes disappeared in this deploy are removed only now, so a
    // config node that was stopped and started again keeps its series.
    metrics.sweep();
  };

  function acquire() {
    if (!rk.enabled) return () => {};
    activeNodes += 1;
    if (activeNodes === 1) {
      if (RED.events && typeof RED.events.on === 'function') RED.events.on('flows:started', onFlowsStarted);
      receiver.start();
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      activeNodes -= 1;
      if (activeNodes === 0) {
        if (RED.events && typeof RED.events.removeListener === 'function') RED.events.removeListener('flows:started', onFlowsStarted);
        receiver.stop();
      }
    };
  }

  async function render() {
    const texts = [];
    const options = exporter?.options;
    if (options?.defaultMetrics) {
      const registry = defaultMetricsRegistry({
        promClient,
        prefix: options.prefix,
        hostLabel: options.hostLabel,
        deployCount: () => deployCount,
        editorCommsClients: () => editorComms.count,
        editorCommsClientAge: () => editorComms.oldestAgeSeconds
      });
      texts.push(await registry.metrics());
    }
    texts.push(await metrics.metrics());
    texts.push(await flowMetrics.metrics());
    if (options?.includeGlobalRegistry) texts.push(await promClient.register.metrics());
    return receiver.render(texts);
  }

  function installHttpNodeEndpoint() {
    if (httpNodeEndpointInstalled) return true;
    if (typeof RED.httpNode?.use !== 'function') return false;
    RED.httpNode.use((request, response, next) => {
      const active = exporter;
      const options = active?.options;
      if (!options || options.mode !== 'httpNode' || request.path !== options.path) return next();
      if (options.authType === 'bearer' && !hasBearerToken(request.headers.authorization, metricsToken)) {
        response.set('WWW-Authenticate', 'Bearer').status(401).end();
        return;
      }
      render().then((text) => {
        response.status(200).set('Content-Type', CONTENT_TYPE).send(text);
      }, (error) => {
        log.error(`Metrics rendering failed: ${error.message}`, { key: 'METRICS_RENDER_FAILED' });
        if (!response.headersSent) response.status(500).end();
      });
    });
    httpNodeEndpointInstalled = true;
    return true;
  }

  // Registered on first use, once per palette (PRM-EXP-3), so instances without an admin-mode exporter do not
  // log the kit's missing-adminAuth warning.
  let adminRoute;
  const getAdminRoute = () => adminRoute || (adminRoute = rk.createRouteRegistry({
    method: 'GET',
    path: '/metrics',
    permission: rk.names.permRead,
    // Without an admin-mode exporter in the registry, kit answers 503 NO_ACTIVE_ENTRIES before this runs.
    handler: async (_request, response) => {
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
    flowMetrics,
    tokenConfigured,
    installHttpNodeEndpoint,
    acquire,
    get adminRoute() { return getAdminRoute(); },
    render,
    contentType: CONTENT_TYPE,
    /** PRM-EXP-5: one exporter per Node-RED instance. */
    claimExporter(id, options) {
      if (exporter && exporter.id !== id) return false;
      exporter = { id, options };
      return true;
    },
    releaseExporter(id) {
      if (exporter?.id === id) exporter = undefined;
    }
  };
}

function readMetricsToken(RED) {
  const env = kit.readEnv('REDKERN_PROM_METRICS_TOKEN');
  if (typeof env === 'string' && env.trim() !== '') return env;
  const settings = kit.readSettings(RED, SETTINGS_TYPE, { metricsToken: { type: 'str' } });
  return typeof settings.metricsToken === 'string' && settings.metricsToken.trim() !== ''
    ? settings.metricsToken
    : undefined;
}

function hasBearerToken(header, expectedToken) {
  if (typeof header !== 'string' || typeof expectedToken !== 'string') return false;
  const match = /^Bearer ([\x21-\x7E]+)$/i.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

module.exports = { getPalette, DEFAULT_PORT, SETTINGS_TYPE, CONTENT_TYPE, ADMIN_CONTENT_TYPE, hasBearerToken };
