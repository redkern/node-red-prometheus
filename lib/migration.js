'use strict';

// PRM-MIG-1: migration descriptor consumed by @redkern/node-red-migrate (MIG-ARCH-1).
// The descriptor is plain data; migrateFlow() is the reference implementation of the same mapping
// and is what the tests and the CI descriptor check exercise.

const LEGACY_PACKAGE = '@yroshcha/node-red-contrib-nodered-metrics';

const METRIC_FIELDS = Object.freeze([
  'name', 'metric', 'operation', 'autoStep', 'step', 'stepType', 'status', 'statusType',
  'value', 'valueType', 'duration', 'durationType', 'durationUnit', 'labels'
]);
const CONFIG_FIELDS = Object.freeze(['name', 'metricType', 'metricName', 'help', 'labelNames', 'buckets', 'withDuration']);

const DESCRIPTOR = Object.freeze({
  version: 1,
  domain: 'prom',
  package: '@redkern/node-red-prometheus',
  legacyPackage: LEGACY_PACKAGE,
  types: Object.freeze([
    Object.freeze({
      from: 'nodered-metric-config',
      to: 'redkern-prom-metric-config',
      when: Object.freeze({ field: 'metricType', notEquals: 'default-metrics' }),
      ports: Object.freeze({ inputs: 0, outputs: 0 }),
      configRefs: Object.freeze([]),
      keep: CONFIG_FIELDS,
      set: Object.freeze({ maxSeriesPerMetric: 1000, allowlist: Object.freeze([]) })
    }),
    Object.freeze({
      from: 'nodered-metric-config',
      to: null,
      when: Object.freeze({ field: 'metricType', equals: 'default-metrics' }),
      foldInto: Object.freeze({ type: 'redkern-prom-exporter', set: Object.freeze({ defaultMetrics: true, legacyHostLabel: true }), copy: Object.freeze({ prefix: 'prefix' }) }),
      report: 'Default metrics move to the exporter node (PRM-DEF-1); the legacy host label is kept on.'
    }),
    Object.freeze({
      from: 'nodered-metric',
      to: 'redkern-prom-metric',
      ports: Object.freeze({ inputs: 1, outputs: 1 }),
      configRefs: Object.freeze([Object.freeze({ field: 'metric', type: 'redkern-prom-metric-config' })]),
      keep: METRIC_FIELDS,
      set: Object.freeze({ legacyPayload: true, timer: '' })
    }),
    Object.freeze({
      from: 'nodered-metrics-exporter',
      to: 'redkern-prom-exporter',
      ports: Object.freeze({ inputs: 0, outputs: 0 }),
      configRefs: Object.freeze([]),
      keep: Object.freeze(['name']),
      drop: Object.freeze(['path']),
      set: Object.freeze({
        mode: 'internal',
        host: '',
        defaultMetrics: false,
        prefix: 'nodered_',
        legacyHostLabel: true,
        allowUnauthenticated: true,
        includeGlobalRegistry: false
      }),
      report: 'The endpoint moves from httpNode <path> to port 9550 /metrics; scrape both until the old palette is removed (PRM-MIG-2).'
    })
  ]),
  credentials: Object.freeze({ 'redkern-prom-exporter': Object.freeze({ token: 'password' }) }),
  legacy: Object.freeze({
    labels: Object.freeze(['host']),
    payload: 'msg.payload = { op, val, labels }'
  }),
  coexistence: 'Own registry: no double registration with the legacy palette; legacy series stay on the httpNode endpoint (PRM-MIG-3).'
});

function matches(rule, node) {
  if (rule.from !== node.type) return false;
  if (!rule.when) return true;
  const value = node[rule.when.field];
  if (Object.hasOwn(rule.when, 'equals')) return value === rule.when.equals;
  if (Object.hasOwn(rule.when, 'notEquals')) return value !== rule.when.notEquals;
  return true;
}

/**
 * Reference implementation of DESCRIPTOR over a flow export.
 * @param {any[]} flow
 */
function migrateFlow(flow) {
  if (!Array.isArray(flow)) throw new TypeError('Node-RED flow export must be a JSON array');
  const report = { converted: 0, removed: 0, unchanged: 0, notes: [] };
  const folds = [];
  const output = [];
  for (const source of flow) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new TypeError('Node-RED flow entries must be objects');
    const rule = DESCRIPTOR.types.find((candidate) => matches(candidate, source));
    if (!rule) {
      report.unchanged += 1;
      output.push({ ...source });
      continue;
    }
    if (rule.to === null) {
      folds.push({ rule, source });
      report.removed += 1;
      report.notes.push({ id: source.id, note: rule.report });
      continue;
    }
    const node = { id: source.id, type: rule.to };
    for (const key of ['z', 'g', 'x', 'y', 'wires', 'd']) if (Object.hasOwn(source, key)) node[key] = source[key];
    for (const key of rule.keep) if (Object.hasOwn(source, key)) node[key] = source[key];
    Object.assign(node, structuredClone(rule.set));
    output.push(node);
    report.converted += 1;
    if (rule.report) report.notes.push({ id: source.id, note: rule.report.replace('<path>', String(source.path || '/nodeRedMetrics')) });
  }
  for (const { rule, source } of folds) {
    const targets = output.filter((node) => node.type === rule.foldInto.type);
    if (targets.length === 0) {
      report.notes.push({ id: source.id, note: 'No exporter in this flow set: enable default metrics on the exporter manually.' });
      continue;
    }
    for (const target of targets) {
      Object.assign(target, rule.foldInto.set);
      for (const [from, to] of Object.entries(rule.foldInto.copy)) {
        if (source[from] !== undefined && source[from] !== '') target[to] = source[from];
      }
    }
  }
  return { flow: output, report };
}

module.exports = { DESCRIPTOR, migrateFlow, LEGACY_PACKAGE };
