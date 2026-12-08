'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const promClient = require('@prometheus-io/client');
const { createMetricRegistry, normalizeDefinition, numberList } = require('../../lib/registry.js');

function setup() {
  const warnings = [];
  const registry = createMetricRegistry({ promClient, warn: (key, message) => warnings.push({ key, message }) });
  return { registry, warnings };
}

function def(overrides) {
  const parsed = normalizeDefinition({ type: 'counter', name: 'x_total', labelNames: ['a'], ...overrides });
  assert.ok(parsed.ok, JSON.stringify(parsed.errors));
  return parsed.value;
}

test('PRM-REG-1: metrics live in a private registry, not the client global one', async () => {
  const { registry } = setup();
  const { handle } = registry.ensure('n1', def({ name: 'private_only_total' }));
  handle.write('inc', { a: '1' }, 1);
  assert.match(await registry.metrics(), /private_only_total\{a="1"\} 1/);
  assert.equal(promClient.register.getSingleMetric('private_only_total'), undefined);
});

test('PRM-REG-5: same contract shares a metric, a different contract is a conflict', () => {
  const { registry } = setup();
  const first = registry.ensure('n1', def());
  const second = registry.ensure('n2', def({ help: 'other help' }));
  assert.ok(first.ok && second.ok);
  second.handle.write('inc', { a: '1' }, 2);
  const conflict = registry.ensure('n3', def({ labelNames: ['b'] }));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'CONTRACT_CONFLICT');
});

test('PRM-REG-3: release keeps series until sweep, re-adoption keeps the counter', async () => {
  const { registry } = setup();
  registry.ensure('n1', def()).handle.write('inc', { a: '1' }, 5);
  registry.release('n1', 'x_total');
  assert.ok(registry.has('x_total'));
  registry.ensure('n1b', def());
  assert.deepEqual(registry.sweep(), []);
  assert.match(await registry.metrics(), /x_total\{a="1"\} 5/);
  registry.release('n1b', 'x_total');
  assert.deepEqual(registry.sweep(), ['x_total']);
  assert.equal(registry.has('x_total'), false);
  assert.equal(registry.release('missing', 'nope'), false);
});

test('PRM-REG-4: changing the contract of an orphaned metric recreates it with a warning', async () => {
  const { registry, warnings } = setup();
  registry.ensure('n1', def()).handle.write('inc', { a: '1' }, 5);
  registry.release('n1', 'x_total');
  const recreated = registry.ensure('n2', def({ type: 'gauge', labelNames: ['b'] }));
  assert.ok(recreated.ok);
  assert.equal(recreated.handle.type, 'gauge');
  assert.ok(warnings.some((w) => w.key === 'RECREATE:x_total'));
  assert.doesNotMatch(await registry.metrics(), /x_total\{a="1"\}/);
});

test('the same owner can change its own contract', () => {
  const { registry } = setup();
  registry.ensure('n1', def());
  assert.ok(registry.ensure('n1', def({ labelNames: ['z'] })).ok);
});

test('PRM-CARD-3: drops are counted in redkern_prom_dropped_series_total', async () => {
  const { registry } = setup();
  const { handle } = registry.ensure('n1', def({ maxSeries: 1 }));
  let notified = 0;
  const off = handle.onDrop(() => { notified += 1; });
  assert.equal(handle.write('inc', { a: '1' }, 1), 'ok');
  assert.equal(handle.write('inc', { a: '2' }, 1), 'dropped');
  off();
  assert.equal(handle.write('inc', { a: '3' }, 1), 'dropped');
  assert.equal(notified, 1);
  assert.equal(handle.series, 1);
  assert.match(await registry.metrics(), /redkern_prom_dropped_series_total\{metric="x_total"\} 2/);
});

test('PRM-FLW-18: flow cardinality drops use the shared dropped-series counter', async () => {
  const { registry } = setup();
  registry.recordDroppedSeries('nodered_flow_info');
  assert.match(await registry.metrics(), /redkern_prom_dropped_series_total\{metric="nodered_flow_info"\} 1/);
});

test('limits of an adopted orphan are refreshed; differing live limits warn', () => {
  const { registry, warnings } = setup();
  registry.ensure('n1', def({ maxSeries: 1 }));
  registry.release('n1', 'x_total');
  const { handle } = registry.ensure('n2', def({ maxSeries: 5 }));
  for (const value of ['1', '2', '3']) assert.equal(handle.write('inc', { a: value }, 1), 'ok');
  registry.ensure('n3', def({ maxSeries: 7 }));
  assert.ok(warnings.some((w) => w.key === 'LIMIT:x_total'));
});

test('PRM-MET-1: write semantics per metric type', async () => {
  const { registry } = setup();
  const counter = registry.ensure('c', def({ name: 'c_total', labelNames: [] })).handle;
  assert.equal(counter.write('inc', {}, 1), 'ok');
  assert.equal(counter.write('set', {}, 1), 'unsupported');
  assert.equal(counter.write('inc', {}, -1), 'invalid');
  assert.equal(counter.write('inc', {}, Number.NaN), 'invalid');
  const gauge = registry.ensure('g', def({ type: 'gauge', name: 'g', labelNames: [] })).handle;
  for (const [op, v] of [['set', 10], ['inc', 2], ['dec', 5]]) assert.equal(gauge.write(op, {}, v), 'ok');
  const histogram = registry.ensure('h', def({ type: 'histogram', name: 'h_seconds', labelNames: [], buckets: '0.1, 1' })).handle;
  assert.equal(histogram.write('observe', {}, 0.5), 'ok');
  const summary = registry.ensure('s', def({ type: 'summary', name: 's_seconds', labelNames: [], percentiles: '0.5,0.9', maxAgeSeconds: 60, ageBuckets: 5 })).handle;
  assert.equal(summary.write('observe', {}, 0.5), 'ok');
  assert.ok(summary.supports('observe'));
  const text = await registry.metrics();
  assert.match(text, /^c_total 1$/m);
  assert.match(text, /^g 7$/m);
  assert.match(text, /h_seconds_bucket\{le="1"\} 1/);
  assert.match(text, /s_seconds\{quantile="0.9"\} 0.5/);
});

test('normalizeDefinition rejects invalid definitions', () => {
  const cases = [
    [{ type: 'meter', name: 'x' }, 'INVALID_TYPE'],
    [{ type: 'counter', name: '1x' }, 'INVALID_NAME'],
    [{ type: 'counter', name: 'redkern_prom_x' }, 'RESERVED_NAME'],
    [{ type: 'counter', name: 'x', labelNames: ['1a'] }, 'INVALID_LABEL'],
    [{ type: 'counter', name: 'x', labelNames: ['__a'] }, 'INVALID_LABEL'],
    [{ type: 'histogram', name: 'x', labelNames: ['le'] }, 'RESERVED_LABEL'],
    [{ type: 'counter', name: 'x', labelNames: ['a', 'a'] }, 'DUPLICATE_LABEL'],
    [{ type: 'histogram', name: 'x', buckets: '1, a' }, 'INVALID_BUCKETS'],
    [{ type: 'histogram', name: 'x', buckets: '2, 1' }, 'INVALID_BUCKETS'],
    [{ type: 'summary', name: 'x', percentiles: '1.5' }, 'INVALID_PERCENTILES'],
    [{ type: 'summary', name: 'x', maxAgeSeconds: 'x', ageBuckets: 1 }, 'INVALID_MAX_AGE'],
    [{ type: 'summary', name: 'x', maxAgeSeconds: 10 }, 'INVALID_AGE_BUCKETS'],
    [{ type: 'counter', name: 'x', labelNames: ['a'], allowlist: { b: ['1'] } }, 'UNKNOWN_LABEL']
  ];
  for (const [input, code] of cases) {
    const result = normalizeDefinition(input);
    assert.equal(result.ok, false, code);
    assert.ok(result.errors.some((error) => error.code === code), `${code}: ${JSON.stringify(result.errors)}`);
  }
  const empty = normalizeDefinition({});
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.some((error) => error.code === 'INVALID_TYPE'));
  const ok = normalizeDefinition({ type: 'counter', name: 'x_total', labelNames: 'nope' });
  assert.ok(ok.ok);
  assert.deepEqual(ok.value.labelNames, []);
  assert.equal(ok.value.help, 'x_total');
});

test('numberList parses arrays and strings', () => {
  assert.deepEqual(numberList([1, '2']), [1, 2]);
  assert.deepEqual(numberList(''), []);
  assert.deepEqual(numberList(undefined), []);
  assert.equal(numberList('x'), null);
});
