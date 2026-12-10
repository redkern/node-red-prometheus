'use strict';

const { getPalette } = require('../lib/palette.js');
const { normalizeDefinition } = require('../lib/registry.js');
const { createWarnOnce, describeError } = require('../lib/warn-once.js');

const TYPE_CONFIG = 'redkern-prom-metric-config';
const TYPE_METRIC = 'redkern-prom-metric';
const TYPE_EXPORTER = 'redkern-prom-exporter';
const AUTO_LABELS = Object.freeze(['step', 'status', 'process']);
const OPERATIONS = Object.freeze(['inc', 'dec', 'set', 'observe', 'startTimer', 'stopTimer']);
const VALUE_TYPES = Object.freeze(['msg', 'flow', 'global', 'env', 'num', 'str']);
const PREFIX = /^(?:[a-zA-Z_:][a-zA-Z0-9_:]*)?$/;

module.exports = function (RED) {
  const palette = getPalette(RED);
  const { rk } = palette;

  // ---------------------------------------------------------------------------------------------
  // redkern-prom-metric-config: one Prometheus metric (PRM-MET-1, PRM-REG-3..5, PRM-CARD-1..4)
  // ---------------------------------------------------------------------------------------------
  function MetricConfigNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(node);
    k.onClose(palette.acquire());
    node.metricName = String(config.metricName || '').trim();
    node.metricType = config.metricType;
    node.handle = undefined;
    node.durationHandle = undefined;
    node.problem = undefined;
    if (!rk.enabled) {
      node.problem = { code: 'PALETTE_DISABLED', text: 'disabled' };
      return;
    }

    const parsed = normalizeDefinition({
      type: config.metricType,
      name: node.metricName,
      help: config.help,
      labelNames: splitList(config.labelNames),
      buckets: config.buckets,
      percentiles: config.percentiles,
      maxAgeSeconds: config.maxAgeSeconds,
      ageBuckets: config.ageBuckets,
      maxSeries: parseLimit(config.maxSeriesPerMetric),
      allowlist: parseAllowlist(config.allowlist)
    });
    if (!parsed.ok) {
      node.problem = { code: 'CONFIG_INVALID', text: 'config invalid' };
      for (const error of parsed.errors) k.log.error(error.message, { key: error.code });
      return;
    }
    const definition = parsed.value;
    const ensured = palette.metrics.ensure(node.id, definition);
    if (!ensured.ok) {
      node.problem = { code: ensured.code, text: 'metric conflict' };
      k.log.error(ensured.message, { key: ensured.code });
      return;
    }
    node.handle = ensured.handle;
    k.onClose(() => { palette.metrics.release(node.id, definition.name); });

    if (definition.type === 'counter' && config.withDuration) {
      const durationName = `${definition.name.replace(/_total$/, '')}_duration_seconds`;
      const duration = normalizeDefinition({
        type: 'histogram',
        name: durationName,
        help: `${definition.help} duration in seconds`,
        labelNames: definition.labelNames,
        buckets: config.durationBuckets,
        maxSeries: definition.maxSeries,
        allowlist: definition.allowlist
      });
      const durationEnsured = duration.ok ? palette.metrics.ensure(node.id, duration.value) : { ok: false, code: 'CONFIG_INVALID', message: duration.errors.map((e) => e.message).join('; ') };
      if (!durationEnsured.ok) {
        k.log.error(durationEnsured.message, { key: durationEnsured.code });
        node.problem = { code: durationEnsured.code, text: 'metric conflict' };
      } else {
        node.durationHandle = durationEnsured.handle;
        k.onClose(() => { palette.metrics.release(node.id, durationName); });
      }
    }
  }
  RED.nodes.registerType(TYPE_CONFIG, MetricConfigNode);

  // ---------------------------------------------------------------------------------------------
  // redkern-prom-metric: writes a metric and always forwards msg (PRM-MET-2..6)
  // ---------------------------------------------------------------------------------------------
  function MetricNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(node);
    k.onClose(palette.acquire());
    const metricConfig = RED.nodes.getNode(config.metric);
    const operation = OPERATIONS.includes(config.operation) ? config.operation : 'inc';
    const autoStep = config.autoStep !== false;
    const timerKey = String(config.timer || config.metric || '');
    const labelRows = Array.isArray(config.labels) ? config.labels.filter((row) => row && typeof row.name === 'string' && row.name.trim()) : [];
    let drops = 0;

    const warnOnce = createWarnOnce((message, meta) => k.log.warn(message, meta), 256);

    if (!rk.enabled) {
      // The kit already shows the disabled/invalid palette overlay.
    } else if (!metricConfig) {
      k.status('error', 'no metric config');
    } else if (metricConfig.problem) {
      k.status('error', metricConfig.problem.text);
    } else if (metricConfig.handle) {
      const unsubscribe = [metricConfig.handle, metricConfig.durationHandle].filter(Boolean).map((handle) => handle.onDrop(() => {
        drops += 1;
        k.status('warn', `dropped ${drops}`);
      }));
      k.onClose(() => { for (const off of unsubscribe) off(); });
    }

    node.on('input', (msg, send, done) => {
      const forward = () => {
        send(msg);
        done();
      };
      let pending;
      try {
        pending = write(msg);
      } catch (error) {
        warnOnce(`WRITE_FAILED:${describeError(error)}`, `Metric write failed: ${describeError(error)}`);
        forward();
        return;
      }
      if (pending && typeof pending.then === 'function') {
        pending.then(forward, (error) => {
          warnOnce(`WRITE_FAILED:${describeError(error)}`, `Metric write failed: ${describeError(error)}`);
          forward();
        });
      } else forward();
    });

    // Returns undefined when finished synchronously, or a promise when a context store is asynchronous.
    function write(msg) {
      if (!rk.enabled || !metricConfig || !metricConfig.handle) {
        if (rk.enabled) warnOnce('METRIC_UNAVAILABLE', 'Metric configuration is missing or invalid; metric write was skipped');
        return undefined;
      }
      const op = operation;

      if (op === 'startTimer') {
        const timers = timersOf(msg, true);
        timers[timerKey] = now();
        return undefined;
      }

      const handle = (op === 'observe' || op === 'stopTimer') && metricConfig.handle.type === 'counter'
        ? metricConfig.durationHandle
        : metricConfig.handle;
      if (!handle) {
        warnOnce(`NO_DURATION:${op}`, `Operation "${op}" on counter "${metricConfig.metricName}" needs "Also track duration"`);
        return undefined;
      }
      const writeOp = op === 'stopTimer' ? 'observe' : op;
      if (!handle.supports(writeOp)) {
        warnOnce(`UNSUPPORTED:${op}`, `Operation "${op}" is not supported by ${handle.type} "${handle.name}"`);
        return undefined;
      }

      const values = {};
      const tasks = [];
      const evaluate = (key, value, type) => {
        const result = evaluateProperty(RED, node, value, type, msg);
        if (result && typeof result.then === 'function') tasks.push(result.then((resolved) => { values[key] = resolved; }));
        else values[key] = result;
      };

      const declared = handle.labelNames;
      if (declared.includes('step')) {
        if (autoStep) values['label:step'] = node.name || node.id;
        else evaluate('label:step', config.step, config.stepType || 'str');
      }
      if (declared.includes('status')) evaluate('label:status', config.status === undefined ? 'success' : config.status, config.statusType || 'str');
      if (declared.includes('process')) evaluate('label:process', 'NR_FLOW_NAME', 'env');
      for (const row of labelRows) evaluate(`label:${row.name.trim()}`, row.value, row.valueType || 'str');

      if (op === 'stopTimer') {
        const timers = timersOf(msg, false);
        const started = timers ? timers[timerKey] : undefined;
        if (typeof started !== 'number') {
          warnOnce('TIMER_MISSING', `stopTimer for "${handle.name}" found no started timer in msg.redkern.prom.timers`);
          return undefined;
        }
        delete timers[timerKey];
        values.value = (now() - started) / 1000;
      } else if (op === 'observe') {
        evaluate('value', config.duration, config.durationType || 'num');
      } else {
        evaluate('value', config.value === undefined || config.value === '' ? '1' : config.value, config.valueType || 'num');
      }

      const finish = () => {
        let value = Number(values.value);
        if (op === 'observe' && config.durationUnit === 'ms') value /= 1000;
        const labels = {};
        for (const key of Object.keys(values)) {
          if (!key.startsWith('label:')) continue;
          const labelValue = toLabelValue(values[key]);
          if (labelValue !== undefined) labels[key.slice(6)] = labelValue;
        }
        const extra = Object.keys(labels).filter((name) => !declared.includes(name));
        const missing = declared.filter((name) => labels[name] === undefined);
        if (extra.length) warnOnce(`EXTRA:${extra.sort().join(',')}`, `Metric "${handle.name}" ignored labels it does not declare: ${extra.join(', ')}`);
        if (missing.length) {
          warnOnce(`MISSING:${missing.sort().join(',')}`, `Metric "${handle.name}" write skipped: missing labels ${missing.join(', ')}`);
          return;
        }
        const final = Object.fromEntries(declared.map((name) => [name, labels[name]]));
        const result = handle.write(writeOp, final, value);
        // supports() was checked above, so the only failure left is an invalid value.
        if (result === 'invalid') warnOnce(`INVALID_VALUE:${op}`, `Metric "${handle.name}" write skipped: value is not a valid number for ${op}`);
      };
      if (tasks.length === 0) return finish();
      return Promise.all(tasks).then(finish);
    }
  }
  RED.nodes.registerType(TYPE_METRIC, MetricNode);

  // ---------------------------------------------------------------------------------------------
  // redkern-prom-exporter: /metrics on a dedicated port or on httpAdmin (PRM-EXP-1..5, PRM-DEF-1..3)
  // ---------------------------------------------------------------------------------------------
  function ExporterNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const k = rk.bind(node);
    k.onClose(palette.acquire());
    const mode = config.mode === undefined ? 'httpNode' : config.mode;
    const prefix = config.prefix === undefined ? 'nodered_' : String(config.prefix);
    const path = config.path === undefined ? '/redkernMetrics' : String(config.path);
    const authType = config.authType === undefined ? 'none' : config.authType;
    const options = {
      mode,
      path,
      authType,
      defaultMetrics: config.defaultMetrics !== false,
      prefix,
      hostLabel: config.hostLabel === true,
      includeGlobalRegistry: config.includeGlobalRegistry === true
    };
    if (!rk.enabled) return;
    if (!['httpNode', 'admin', 'internal'].includes(mode)) {
      k.log.error(`Unsupported exporter mode: ${mode}`, { key: 'INVALID_EXPORTER_MODE' });
      k.status('error', 'invalid mode');
      return;
    }
    if (!PREFIX.test(prefix)) {
      k.log.error('Default metrics prefix must be a valid Prometheus name prefix', { key: 'INVALID_PREFIX' });
      k.status('error', 'invalid prefix');
      return;
    }
    if (mode === 'httpNode') {
      if (!['none', 'bearer'].includes(authType)) {
        k.log.error(`Unsupported endpoint authentication: ${authType}`, { key: 'INVALID_ENDPOINT_AUTH' });
        k.status('error', 'invalid authentication');
        return;
      }
      if (!isValidEndpointPath(path)) {
        k.log.error('Metrics endpoint path must be an absolute URL path without query, fragment, or empty segments', { key: 'INVALID_ENDPOINT_PATH' });
        k.status('error', 'invalid endpoint path');
        return;
      }
      if (authType === 'bearer' && !palette.tokenConfigured) {
        k.log.error('Bearer authentication needs REDKERN_PROM_METRICS_TOKEN or redkernPromExporterMetricsToken in settings.js', { key: 'TOKEN_REQUIRED' });
        k.status('error', 'token required');
        return;
      }
      if (!palette.installHttpNodeEndpoint()) {
        k.log.error('Node-RED httpNode endpoint is unavailable', { key: 'HTTP_NODE_UNAVAILABLE' });
        k.status('error', 'httpNode unavailable');
        return;
      }
    }
    if (!palette.claimExporter(node.id, options)) {
      k.log.error('Another redkern-prom-exporter is already active on this Node-RED instance', { key: 'DUPLICATE_EXPORTER' });
      k.status('error', 'duplicate exporter');
      return;
    }
    k.onClose(() => palette.releaseExporter(node.id));

    if (mode === 'httpNode' && authType === 'none') {
      k.log.warn(`The ${path} endpoint has no authentication; restrict access with network policy or a private ingress`, { key: 'PUBLIC_METRICS_NO_AUTH' });
    }

    if (mode === 'httpNode') {
      k.status('ok', `httpNode ${path}`);
      return;
    }

    if (mode === 'admin') {
      if (!palette.adminRoute.available) {
        k.status('error', 'adminAuth required');
        return;
      }
      palette.adminRoute.add(node.id, node);
      k.onClose(() => { palette.adminRoute.remove(node.id); });
      k.status('ok', 'admin /metrics');
      return;
    }

    if (!k.internalServer) {
      k.log.error('The dedicated metrics port needs REDKERN_PROM_METRICS_TOKEN (or redkernPromExporterMetricsToken in settings.js); use the admin API mode otherwise', { key: 'TOKEN_REQUIRED' });
      k.status('error', 'token required');
      return;
    }
    // Kit internal server: lazy listener with per-node leases, retry with backoff and status overlays.
    const lease = k.internalServer.acquire(node.id, { node });
    k.track(lease.ready.then(() => k.status('ok', `port ${rk.config.value.internalPort}`)), { label: 'metrics listener' });
  }
  RED.nodes.registerType(TYPE_EXPORTER, ExporterNode);
};

function isValidEndpointPath(path) {
  return typeof path === 'string'
    && path.length <= 200
    && /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(path)
    && !path.split('/').some((segment) => segment === '.' || segment === '..');
}

function splitList(value) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function parseLimit(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function parseAllowlist(rows) {
  const allowlist = {};
  if (!Array.isArray(rows)) return allowlist;
  for (const row of rows) {
    if (!row || typeof row.label !== 'string' || !row.label.trim()) continue;
    const values = splitList(row.values);
    if (values.length) allowlist[row.label.trim()] = values;
  }
  return allowlist;
}

function timersOf(msg, create) {
  if (!msg.redkern || typeof msg.redkern !== 'object') {
    if (!create) return undefined;
    msg.redkern = {};
  }
  if (!msg.redkern.prom || typeof msg.redkern.prom !== 'object') {
    if (!create) return undefined;
    msg.redkern.prom = {};
  }
  if (!msg.redkern.prom.timers || typeof msg.redkern.prom.timers !== 'object') {
    if (!create) return undefined;
    msg.redkern.prom.timers = {};
  }
  return msg.redkern.prom.timers;
}

function now() {
  return performance.timeOrigin + performance.now();
}

function toLabelValue(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return undefined;
}

function evaluateProperty(RED, node, value, type, msg) {
  const valueType = VALUE_TYPES.includes(type) ? type : 'str';
  if (valueType === 'flow' || valueType === 'global') {
    return new Promise((resolve, reject) => {
      RED.util.evaluateNodeProperty(value, valueType, node, msg, (error, result) => (error ? reject(error) : resolve(result)));
    });
  }
  return RED.util.evaluateNodeProperty(value, valueType, node, msg);
}

module.exports.internals = { splitList, parseLimit, parseAllowlist, toLabelValue, timersOf, evaluateProperty, isValidEndpointPath };
