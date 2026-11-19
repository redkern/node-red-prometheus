'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DESCRIPTOR, migrateFlow } = require('../../lib/migration.js');

const legacyFlow = [
  { id: 'tab', type: 'tab', label: 'Flow' },
  { id: 'dm', type: 'nodered-metric-config', metricType: 'default-metrics', prefix: 'nr_' },
  { id: 'c1', type: 'nodered-metric-config', name: 'Events', metricType: 'counter', metricName: 'nodered_events_total', help: 'Events', labelNames: 'step,status,process', buckets: '', withDuration: true, prefix: 'nodered_' },
  { id: 'm1', type: 'nodered-metric', z: 'tab', x: 10, y: 20, name: 'consume', metric: 'c1', operation: 'inc', autoStep: true, step: '', stepType: 'str', status: 'success', statusType: 'str', value: '1', valueType: 'num', duration: '', durationType: 'num', durationUnit: 'seconds', labels: [], wires: [['x']] },
  { id: 'e1', type: 'nodered-metrics-exporter', z: 'tab', name: 'metrics', path: '/nodeRedMetrics', wires: [] },
  { id: 'x', type: 'debug', z: 'tab', wires: [] }
];

test('PRM-MIG-1: maps the three legacy types and folds default metrics into the exporter', () => {
  const { flow, report } = migrateFlow(legacyFlow);
  const byId = Object.fromEntries(flow.map((node) => [node.id, node]));
  assert.equal(byId.dm, undefined);
  assert.equal(byId.c1.type, 'redkern-prom-metric-config');
  assert.equal(byId.c1.metricName, 'nodered_events_total');
  assert.equal(byId.c1.maxSeriesPerMetric, 1000);
  assert.equal(byId.c1.prefix, undefined);
  assert.equal(byId.m1.type, 'redkern-prom-metric');
  assert.equal(byId.m1.legacyPayload, true);
  assert.deepEqual(byId.m1.wires, [['x']]);
  assert.equal(byId.m1.x, 10);
  assert.equal(byId.e1.type, 'redkern-prom-exporter');
  assert.equal(byId.e1.path, undefined);
  assert.equal(byId.e1.defaultMetrics, true);
  assert.equal(byId.e1.prefix, 'nr_');
  assert.equal(byId.e1.legacyHostLabel, true);
  assert.equal(byId.e1.allowUnauthenticated, true);
  assert.equal(byId.x.type, 'debug');
  assert.equal(report.converted, 3);
  assert.equal(report.removed, 1);
  assert.equal(report.unchanged, 2);
  assert.ok(report.notes.some((note) => note.note.includes('/nodeRedMetrics')));
});

test('default metrics without an exporter produce a manual note', () => {
  const { report } = migrateFlow([{ id: 'dm', type: 'nodered-metric-config', metricType: 'default-metrics' }]);
  assert.ok(report.notes.some((note) => note.note.includes('manually')));
});

test('migrateFlow validates input', () => {
  assert.throws(() => migrateFlow({}), /array/);
  assert.throws(() => migrateFlow([null]), /objects/);
});

test('descriptor fields match the editor defaults of the new types', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../nodes/prometheus.html'), 'utf8');
  const defaultsFor = (type) => {
    const start = html.indexOf(`RED.nodes.registerType("${type}"`);
    assert.ok(start >= 0, type);
    const block = html.slice(start, html.indexOf('label:', start));
    return new Set([...block.matchAll(/^\s{12}([a-zA-Z]+):\s*\{/gm)].map((match) => match[1]));
  };
  for (const rule of DESCRIPTOR.types) {
    const target = rule.to || rule.foldInto.type;
    const defaults = defaultsFor(target);
    const fields = [...(rule.keep || []), ...Object.keys(rule.set || rule.foldInto.set), ...Object.values(rule.foldInto?.copy || {})];
    for (const field of fields) assert.ok(defaults.has(field), `${target} has no default for ${field}`);
    for (const ref of rule.configRefs || []) assert.ok(defaults.has(ref.field));
  }
  assert.deepEqual(Object.keys(DESCRIPTOR.credentials), ['redkern-prom-exporter']);
  assert.match(html, /credentials:\s*\{\s*token:\s*\{\s*type:\s*"password"/);
});
