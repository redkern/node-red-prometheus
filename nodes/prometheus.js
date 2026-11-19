'use strict';

const { getPalette } = require('../lib/palette.js');
const { normalizeDefinition } = require('../lib/registry.js');
const { createListener } = require('../lib/listener.js');

const TYPE_CONFIG = 'redkern-prom-metric-config';
const TYPE_METRIC = 'redkern-prom-metric';
const TYPE_EXPORTER = 'redkern-prom-exporter';
const AUTO_LABELS = Object.freeze(['step', 'status', 'process']);
const OPERATIONS = Object.freeze(['inc', 'dec', 'set', 'observe', 'startTimer', 'stopTimer']);
const LEGACY_OPERATIONS = Object.freeze(['inc', 'dec', 'set', 'observe']);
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
    const metricConfig = RED.nodes.getNode(config.metric);
    const operation = OPERATIONS.includes(config.operation) ? config.operation : 'inc';
    const legacyPayload = config.legacyPayload === true;
    const autoStep = config.autoStep !== false;
    const timerKey = String(config.timer || config.metric || '');
    const labelRows = Array.isArray(config.labels) ? config.labels.filter((row) => row && typeof row.name === 'string' && row.name.trim()) : [];
    const warned = new Set();
    let drops = 0;

    const warnOnce = (key, message) => {
      if (warned.has(key)) return;
      if (warned.size > 256) warned.clear();
      warned.add(key);
      k.log.warn(message, { key });
    };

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
        warnOnce(`WRITE_FAILED:${error?.message}`, `Metric write failed: ${error?.message || error}`);
        forward();
        return;
      }
      if (pending && typeof pending.then === 'function') {
        pending.then(forward, (error) => {
          warnOnce(`WRITE_FAILED:${error?.message}`, `Metric write failed: ${error?.message || error}`);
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
      const legacy = legacyPayload ? legacyMetricPayload(msg) : null;
      const op = legacy ? legacy.op : operation;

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
      } else if (legacy) {
        values.value = Number(legacy.val);
      } else if (op === 'observe') {
        evaluate('value', config.duration, config.durationType || 'num');
      } else {
        evaluate('value', config.value === undefined || config.value === '' ? '1' : config.value, config.valueType || 'num');
      }

      const finish = () => {
        let value = Number(values.value);
        if (op === 'observe' && !legacy && config.durationUnit === 'ms') value /= 1000;
        const labels = {};
        for (const key of Object.keys(values)) {
          if (!key.startsWith('label:')) continue;
          const labelValue = toLabelValue(values[key]);
          if (labelValue !== undefined) labels[key.slice(6)] = labelValue;
        }
        if (legacy && legacy.labels) {
          for (const [name, labelValue] of Object.entries(legacy.labels)) {
            const converted = toLabelValue(labelValue);
            if (converted !== undefined) labels[name] = converted;
          }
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
        if (result === 'invalid') warnOnce(`INVALID_VALUE:${op}`, `Metric "${handle.name}" write skipped: value is not a valid number for ${op}`);
        else if (result === 'unsupported') warnOnce(`UNSUPPORTED:${op}`, `Operation "${op}" is not supported by ${handle.type} "${handle.name}"`);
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
    const mode = config.mode === 'admin' ? 'admin' : 'internal';
    const prefix = config.prefix === undefined ? 'nodered_' : String(config.prefix);
    const options = {
      mode,
      defaultMetrics: config.defaultMetrics !== false,
      prefix,
      legacyHostLabel: config.legacyHostLabel === true,
      includeGlobalRegistry: config.includeGlobalRegistry === true
    };
    if (!rk.enabled) return;
    if (!PREFIX.test(prefix)) {
      k.log.error('Default metrics prefix must be a valid Prometheus name prefix', { key: 'INVALID_PREFIX' });
      k.status('error', 'invalid prefix');
      return;
    }
    if (!palette.claimExporter(node.id, options)) {
      k.log.error('Another redkern-prom-exporter is already active on this Node-RED instance', { key: 'DUPLICATE_EXPORTER' });
      k.status('error', 'duplicate exporter');
      return;
    }
    k.onClose(() => palette.releaseExporter(node.id));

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

    if (!palette.port.ok) {
      k.status('error', 'invalid port');
      return;
    }
    const credentialToken = k.readSecret('token');
    const token = credentialToken || palette.envToken;
    let auth;
    if (token) auth = { mode: 'token', token };
    else if (config.allowUnauthenticated === true) auth = { mode: 'none' };
    else {
      k.log.error('Set a metrics token (exporter credentials or REDKERN_PROM_METRICS_TOKEN) or enable "Allow unauthenticated scrape"', { key: 'TOKEN_REQUIRED' });
      k.status('error', 'token required');
      return;
    }
    if (token && config.allowUnauthenticated === true) {
      k.log.warn('A metrics token is configured, so "Allow unauthenticated scrape" is ignored', { key: 'TOKEN_OVERRIDES_UNAUTHENTICATED' });
    }
    const host = String(config.host || '').trim() || rk.config.value.host;
    const listener = createListener({
      host,
      port: palette.port.value,
      auth,
      log: k.log,
      render: async () => ({ status: 200, body: await palette.render(), contentType: palette.contentType })
    });
    k.onStart(async (attempt) => {
      await listener.listen();
      attempt.onClose(() => listener.close());
      k.status('ok', `port ${palette.port.value}`);
    }, { startAlertMs: 30000 }).catch(() => {});
  }
  RED.nodes.registerType(TYPE_EXPORTER, ExporterNode, {
    credentials: { token: { type: 'password' } }
  });
};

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

function legacyMetricPayload(msg) {
  const payload = msg && msg.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (typeof payload.op !== 'string' || !Object.hasOwn(payload, 'val')) return null;
  if (!LEGACY_OPERATIONS.includes(payload.op)) return null;
  const labels = payload.labels || payload.Labels;
  return { op: payload.op, val: payload.val, labels: labels && typeof labels === 'object' && !Array.isArray(labels) ? labels : null };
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

module.exports.internals = { splitList, parseAllowlist, legacyMetricPayload, toLabelValue, timersOf };
