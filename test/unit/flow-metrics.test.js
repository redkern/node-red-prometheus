'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const promClient = require('@prometheus-io/client');
const { createFlowMetrics, readConfig } = require('../../lib/flow-metrics.js');
const { createWarnOnce } = require('../../lib/warn-once.js');

function config(overrides = {}) {
  return {
    enabled: true,
    level: 'node',
    nodeTypes: ['function'],
    sampleRate: 1,
    maxFlows: 3,
    exclude: new Set(),
    buckets: [0.001, 0.1, 1],
    ...overrides
  };
}

function runtime() {
  const hooks = new Map();
  const events = new EventEmitter();
  const handlers = new Set();
  const messages = [];
  return {
    RED: {
      hooks: {
        add(name, callback) { hooks.set(name, callback); },
        remove(name) {
          if (name.startsWith('*.')) {
            for (const key of hooks.keys()) if (key.endsWith(name.slice(1))) hooks.delete(key);
          } else hooks.delete(name);
        }
      },
      events,
      log: {
        ERROR: 20,
        addHandler(handler) { handlers.add(handler); },
        removeHandler(handler) { handlers.delete(handler); }
      }
    },
    hooks,
    events,
    handlers,
    messages
  };
}

test('PRM-FLW-1: flow settings honor environment precedence and reject invalid values', () => {
  const values = {
    REDKERN_PROM_FLOWS_ENABLED: 'true',
    REDKERN_PROM_FLOWS_MAX_FLOWS: '10',
    REDKERN_PROM_FLOWS_NODE_TYPES: 'function,http request',
    REDKERN_PROM_FLOWS_EXCLUDE: 'ignored',
    REDKERN_PROM_FLOWS_BUCKETS: '0.001,0.1',
    REDKERN_PROM_FLOWS_SAMPLE_RATE: '0.25'
  };
  const kit = {
    readEnv: (name) => values[name],
    readSettings: () => ({ flowsEnabled: false, flowsMaxFlows: 20 })
  };
  const parsed = readConfig({}, kit);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.enabled, true);
  assert.equal(parsed.value.maxFlows, 10);
  assert.deepEqual(parsed.value.nodeTypes, ['function', 'http request']);
  assert.deepEqual(parsed.value.buckets, [0.001, 0.1]);

  const defaults = readConfig({}, {
    readEnv: () => undefined,
    readSettings: () => ({ flowsEnabled: false, flowsSampleRate: 0.5 })
  });
  assert.equal(defaults.ok, true);
  assert.equal(defaults.value.enabled, false);
  assert.equal(defaults.value.sampleRate, 0.5);
  assert.equal(readConfig({}, {
    readEnv: () => undefined,
    readSettings: () => ({ flowsSampleRate: true })
  }).ok, false);

  const invalid = [
    { REDKERN_PROM_FLOWS_ENABLED: 'yes' },
    { REDKERN_PROM_FLOWS_LEVEL: 'invalid' },
    { REDKERN_PROM_FLOWS_SAMPLE_RATE: '1.1' },
    { REDKERN_PROM_FLOWS_SAMPLE_RATE: 'NaN' },
    { REDKERN_PROM_FLOWS_MAX_FLOWS: '0' },
    { REDKERN_PROM_FLOWS_MAX_FLOWS: '1.5' },
    { REDKERN_PROM_FLOWS_MAX_FLOWS: '9007199254740992' },
    { REDKERN_PROM_FLOWS_BUCKETS: '1,1' },
    { REDKERN_PROM_FLOWS_BUCKETS: '0,1' },
    { REDKERN_PROM_FLOWS_BUCKETS: 'not-a-number' },
    { REDKERN_PROM_FLOWS_BUCKETS: '1,,2' },
    { REDKERN_PROM_FLOWS_NODE_TYPES: 'function,function' },
    { REDKERN_PROM_FLOWS_NODE_TYPES: 'function,,inject' },
    { REDKERN_PROM_FLOWS_NODE_TYPES: [true] },
    { REDKERN_PROM_FLOWS_NODE_TYPES: true },
    { REDKERN_PROM_FLOWS_EXCLUDE: 'tab-1,' }
  ];
  for (const env of invalid) {
    assert.equal(readConfig({}, {
      readEnv: (name) => env[name],
      readSettings: () => ({})
    }).ok, false, JSON.stringify(env));
  }
  assert.equal(readConfig({}, {
    readEnv: () => undefined,
    readSettings: () => ({ flowsBuckets: [] })
  }).ok, false);
});

test('PRM-FLW-6, PRM-FLW-7, PRM-FLW-8, PRM-FLW-9, PRM-FLW-10, PRM-FLW-11, PRM-FLW-12, PRM-FLW-13, PRM-FLW-15, PRM-FLW-29: hooks aggregate metrics', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config(),
    log: { error: (message, meta) => rt.messages.push({ message, meta }) },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  rt.hooks.get('onSend.redkern-prom-flows')(null);
  const earlyNode = { id: 'early-node', type: 'function', z: 'tab-1' };
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node: earlyNode } });
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node: earlyNode } });
  for (const handler of rt.handlers) handler.emit('log', { level: 20, z: 'tab-1', id: 'early-error', type: 'function' });
  rt.events.emit('flows:started', {
    config: { flows: [
      { id: 'tab-1', type: 'tab', label: 'Orders' },
      { id: 'folders', type: 'redkern-flow-folders-layout', layout: JSON.stringify({ version: 1, tabs: { 'tab-1': { path: 'Sales/Orders' } } }) },
      { id: 'node-1', type: 'function', z: 'tab-1' }
    ] }
  });
  for (const handler of rt.handlers) {
    handler.emit('log', null);
    handler.emit('log', { level: 10, z: 'tab-1', id: 'node-1', type: 'function' });
    handler.emit('log', { level: 20, z: 'tab-1', type: 'function' });
  }
  const flow = { id: 'tab-1', isGlobalFlow: false, parent: { isGlobalFlow: true } };
  const node = { id: 'node-1', type: 'function', z: 'tab-1', _flow: flow };
  const msg = Object.freeze({ payload: 'unchanged' });
  rt.hooks.get('onSend.redkern-prom-flows')([
    { source: { node } },
    { source: { node } }
  ]);
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node }, msg });
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node }, msg });
  const error = new Error('test failure');
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node }, msg: {}, error });
  for (const handler of rt.handlers) handler.emit('log', { level: 20, z: 'tab-1', id: node.id, type: node.type, msg: error });
  for (const handler of rt.handlers) handler.emit('log', { level: 20, z: 'tab-1', id: node.id, type: node.type, msg: 'direct error' });

  const text = await metrics.metrics();
  assert.match(text, /nodered_flow_messages_sent_total\{flow_id="tab-1"\} 2/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_completed_total\{flow_id="tab-1",node_type="function"\} 2/);
  assert.match(text, /nodered_flow_errors_total\{flow_id="tab-1",node_type="function"\} 2/);
  assert.match(text, /nodered_flow_node_duration_seconds_count\{flow_id="tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_info\{flow_id="tab-1",flow_name="Orders",folder="Sales\/Orders",disabled="false"\} 1/);
  assert.match(text, /redkern_prom_flows_enabled 1/);
  assert.deepEqual(msg, { payload: 'unchanged' });
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node: { id: 'other-node', z: 'tab-1', type: 'inject' } } });
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node }, msg: {} });
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node } });
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node }, msg: null });
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node: null }, msg: null });
});

test('PRM-FLW-14, PRM-FLW-26, PRM-FLW-27: deploys preserve tracked IDs and remove deleted tabs', async () => {
  const rt = runtime();
  const warnings = [];
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow', sampleRate: 0 }),
    log: { error() {} },
    warnOnce: createWarnOnce((message, meta) => warnings.push([meta.key, message]), 10),
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  const tabs = (label, includeSecond = false) => ({
    flows: [
      { id: 'tab-1', type: 'tab', label },
      ...(includeSecond ? [{ id: 'tab-2', type: 'tab', label: 'Second' }] : [])
    ]
  });
  rt.events.emit('flows:started', { config: tabs('Before', true) });
  const flow = { id: 'tab-1', isGlobalFlow: false, parent: { isGlobalFlow: true } };
  const node = { id: 'node-1', type: 'inject', z: 'tab-1', _flow: flow };
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node } });
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node } });
  for (const handler of rt.handlers) {
    handler.emit('log', { level: 20, z: 'tab-2', id: 'node-2', type: 'inject' });
    handler.emit('log', { level: 20, z: 'tab-2', id: 'node-2', type: 'inject' });
  }
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node } });
  rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node } });
  const secondNode = { id: 'node-2', type: 'inject', z: 'tab-2', _flow: { id: 'tab-2', isGlobalFlow: false, parent: { isGlobalFlow: true } } };
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node: secondNode } });
  rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab-0', type: 'tab', label: 'New tab' },
    { id: 'tab-1', type: 'tab', label: 'Renamed' },
    { id: 'tab-2', type: 'tab', label: 'Second' }
  ] } });
  let text = await metrics.metrics();
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-1"\} 1/);
  assert.match(text, /nodered_flow_messages_completed_total\{flow_id="tab-1"\} 3/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-2"\} 1/);
  assert.match(text, /nodered_flow_errors_total\{flow_id="tab-2"\} 2/);
  assert.match(text, /flow_name="Renamed"/);

  rt.events.emit('flows:started', { config: tabs('Renamed') });
  text = await metrics.metrics();
  assert.doesNotMatch(text, /tab-2/);
  assert.doesNotMatch(text, /tab-0/);
  assert.equal(warnings.length, 0);
});

test('node-level counter cache refreshes when a node changes type or flow', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ nodeTypes: ['function', 'http request'], sampleRate: 0 }),
    log: { error() {} },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  const flow = (id) => ({ id, isGlobalFlow: false, parent: { isGlobalFlow: true } });
  const started = (type, z) => rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab-1', type: 'tab', label: 'First' },
    { id: 'tab-2', type: 'tab', label: 'Second' },
    { id: 'node-1', type, z }
  ] } });
  const node = { id: 'node-1', type: 'function', z: 'tab-1', _flow: flow('tab-1') };
  const receive = () => rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node } });
  const complete = () => rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node } });

  started('function', 'tab-1');
  for (const handler of rt.handlers) {
    handler.emit('log', { level: 20, z: 'tab-1', id: 'node-1', type: 'function' });
    handler.emit('log', { level: 20, z: 'tab-1', id: 'node-1', type: 'function' });
  }
  receive();
  complete();

  node.type = 'http request';
  started('http request', 'tab-1');
  receive();
  complete();

  node.type = 'function';
  node.z = 'tab-2';
  node._flow = flow('tab-2');
  started('function', 'tab-2');
  receive();
  complete();

  const text = await metrics.metrics();
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_completed_total\{flow_id="tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_errors_total\{flow_id="tab-1",node_type="function"\} 2/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-1",node_type="http request"\} 1/);
  assert.match(text, /nodered_flow_messages_completed_total\{flow_id="tab-1",node_type="http request"\} 1/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-2",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_completed_total\{flow_id="tab-2",node_type="function"\} 1/);
});

test('PRM-FLW-20: disabled tabs retain metadata only and excluded tabs are omitted', async () => {
  const rt = runtime();
  const warnings = [];
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow', maxFlows: 4, exclude: new Set(['excluded']) }),
    log: { error() {} },
    warnOnce: (...args) => warnings.push(args),
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  rt.events.emit('flows:started', { config: [
    { id: 'active', type: 'tab', name: 'Active' },
    { id: 'disabled', type: 'tab', label: 'Disabled', disabled: true },
    { id: 'excluded', type: 'tab', label: 'Excluded' },
    { id: 'id-only', type: 'tab' }
  ] });
  const root = { isGlobalFlow: true };
  for (const id of ['active', 'disabled', 'excluded', 'id-only']) {
    const node = { id: `node-${id}`, z: id, type: 'inject', _flow: { id, isGlobalFlow: false, parent: root } };
    rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node } });
  }
  const text = await metrics.metrics();
  assert.match(text, /nodered_flow_info\{flow_id="disabled",flow_name="Disabled",folder="",disabled="true"\} 1/);
  assert.match(text, /nodered_flow_info\{flow_id="id-only",flow_name="id-only",folder="",disabled="false"\} 1/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="active"\} 1/);
  assert.doesNotMatch(text, /nodered_flow_messages_received_total\{flow_id="disabled"/);
  assert.doesNotMatch(text, /flow_id="excluded"/);
  rt.events.emit('flows:started', {});
  assert.ok(warnings.some(([key]) => key === 'FLOWS_CONFIG_UNAVAILABLE'));
});

test('PRM-FLW-3: disabled flow metrics register no hooks', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ enabled: false }),
    log: { error() {} },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => false
  });
  assert.equal(rt.hooks.size, 0);
  assert.equal(metrics.hooksActive(), false);
  assert.match(await metrics.metrics(), /redkern_prom_flows_enabled 0/);
});

test('PRM-FLW-17, PRM-FLW-18, PRM-FLW-19: flow ID overflow and unresolved nodes use the bounded other slot', async () => {
  const rt = runtime();
  const dropped = [];
  const warnings = [];
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow', maxFlows: 2, sampleRate: 0 }),
    log: { error() {} },
    warnOnce: (...args) => warnings.push(args),
    recordDroppedSeries: (name) => dropped.push(name),
    hasExporter: () => true
  });
  rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab-1', type: 'tab', label: 'First' },
    { id: 'tab-2', type: 'tab', label: 'Second' },
    { id: 'tab-3', type: 'tab', label: 'Third' },
    { id: 'known-node', type: 'inject', z: 'tab-1' }
  ] } });
  const callback = rt.hooks.get('onReceive.redkern-prom-flows');
  const root = { isGlobalFlow: true };
  for (const id of ['tab-1', 'tab-2', 'tab-3']) {
    const node = { id: `node-${id}`, z: id, type: 'inject', _flow: { id, isGlobalFlow: false, parent: root } };
    callback({ destination: { node } });
  }
  callback({ destination: { node: { id: 'unknown', z: 'unknown-tab', type: 'inject' } } });
  callback({ destination: { node: { id: 'known-node', type: 'inject' } } });
  callback({ destination: { node: { id: 'overflow-node', z: 'tab-3', type: 'inject' } } });
  callback({ destination: { node: { id: 'without-flow', type: 'inject' } } });
  callback({ destination: { node: null } });
  const text = await metrics.metrics();
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-1"\} 2/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="other"\} 4/);
  assert.doesNotMatch(text, /flow_id="tab-2"/);
  assert.match(text, /redkern_prom_flows_unresolved_total 1/);
  assert.match(text, /nodered_flow_info\{flow_id="other",flow_name="other",folder="",disabled="false"\} 1/);
  assert.equal(dropped.length, 12);
  assert.equal(dropped.filter((name) => name === 'nodered_flow_info').length, 2);
  assert.ok(warnings.some(([key]) => key === 'FLOWS_UNRESOLVED_FLOW:known-node'));
  callback(null);
  for (const handler of rt.handlers) handler.emit('log', { level: 20, z: 'unknown-tab', id: 'unknown', type: 'inject' });
  rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab-1', type: 'tab', label: 'First' },
    { id: 'tab-2', type: 'tab', label: 'Second' },
    { id: 'tab-3', type: 'tab', label: 'Third' }
  ] } });
  rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab-1', type: 'tab', label: 'First' },
    { id: 'tab-2', type: 'tab', label: 'Second' },
    { id: 'tab-3', type: 'tab', label: 'Third' }
  ] } });
});

test('node type flow is represented with a node_type label', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ nodeTypes: ['flow'], sampleRate: 0 }),
    log: { error() {} },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  rt.events.emit('flows:started', { config: { flows: [{ id: 'tab', type: 'tab', label: 'Flow' }] } });
  const node = { id: 'node', type: 'flow', z: 'tab', _flow: { id: 'tab', isGlobalFlow: false, parent: { isGlobalFlow: true } } };
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node } });
  assert.match(await metrics.metrics(), /nodered_flow_messages_received_total\{flow_id="tab",node_type="flow"\} 1/);
});

test('PRM-FLW-24: one hundred consecutive hook exceptions disable hooks without escaping', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow' }),
    log: { error: (message) => rt.messages.push(message) },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  rt.hooks.get('onComplete.redkern-prom-flows')({
    node: { node: { id: 'early-node', type: 'inject', z: 'tab' } }
  });
  const callback = rt.hooks.get('onSend.redkern-prom-flows');
  const invalidEvents = new Proxy([], { get() { throw new Error('injected hook failure'); } });
  callback(invalidEvents);
  callback([]);
  for (let count = 0; count < 100; count += 1) callback(invalidEvents);
  assert.equal(metrics.hooksActive(), false);
  assert.equal(rt.hooks.size, 0);
  const text = await metrics.metrics();
  assert.match(text, /redkern_prom_flows_hook_errors_total 101/);
  assert.match(text, /redkern_prom_flows_enabled 0/);
});

test('PRM-FLW-4: collection stays active without an exporter and warns once', async () => {
  const rt = runtime();
  const warnings = [];
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow' }),
    log: { error() {} },
    warnOnce: createWarnOnce((message, meta) => warnings.push([meta.key, message]), 10),
    recordDroppedSeries() {},
    hasExporter: () => false
  });
  rt.events.emit('flows:started', { config: { flows: [{ id: 'tab', type: 'tab', label: 'Flow' }] } });
  rt.events.emit('flows:started', { config: { flows: [{ id: 'tab', type: 'tab', label: 'Flow' }] } });
  assert.equal(metrics.hooksActive(), true);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], 'FLOWS_NO_EXPORTER');
  assert.match(await metrics.metrics(), /redkern_prom_flows_enabled 1/);
});

test('PRM-FLW-22: activity uses the coarse clock snapshot, not per-message time', async () => {
  const rt = runtime();
  const originalNow = Date.now;
  Date.now = () => 1_234_567;
  let metrics;
  try {
    metrics = createFlowMetrics({
      RED: rt.RED,
      promClient,
      config: config({ level: 'flow' }),
      log: { error() {} },
      warnOnce() {},
      recordDroppedSeries() {},
      hasExporter: () => true
    });
  } finally {
    Date.now = originalNow;
  }
  rt.events.emit('flows:started', { config: { flows: [{ id: 'tab', type: 'tab', label: 'Flow' }] } });
  const node = { id: 'node', z: 'tab', type: 'inject', _flow: { id: 'tab', isGlobalFlow: false, parent: { isGlobalFlow: true } } };
  rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node } });
  assert.match(await metrics.metrics(), /nodered_flow_last_activity_timestamp_seconds\{flow_id="tab"\} 1234\.567/);
});

test('invalid flow-folder JSON falls back to empty folder metadata', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow' }),
    log: { error() {} },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab', type: 'tab', label: 'Flow' },
    { id: 'folders', type: 'redkern-flow-folders-layout', layout: '{invalid' }
  ] } });
  assert.match(await metrics.metrics(), /nodered_flow_info\{flow_id="tab",flow_name="Flow",folder="",disabled="false"\} 1/);
});

test('non-string folder paths are normalized to an empty folder', async () => {
  const rt = runtime();
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow' }),
    log: { error() {} },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  rt.events.emit('flows:started', { config: { flows: [
    { id: 'tab', type: 'tab', label: 'Flow' },
    { id: 'folders', type: 'redkern-flow-folders-layout', layout: { version: 1, tabs: { tab: { path: 123 } } } }
  ] } });
  assert.match(await metrics.metrics(), /nodered_flow_info\{flow_id="tab",flow_name="Flow",folder="",disabled="false"\} 1/);
});

test('missing Hooks API is reported and leaves flow collection inactive', async () => {
  const rt = runtime();
  const errors = [];
  delete rt.RED.hooks;
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow' }),
    log: { error: (...args) => errors.push(args) },
    warnOnce() {},
    recordDroppedSeries() {},
    hasExporter: () => true
  });
  assert.equal(metrics.hooksActive(), false);
  assert.match(errors[0][0], /Hooks API is unavailable/);
});

test('hook registration failures clean up and are reported', () => {
  for (const useError of [true, false]) {
    const rt = runtime();
    const errors = [];
    const failure = (message) => useError ? new Error(message) : message;
    rt.RED.hooks.add = () => { throw failure('registration failed'); };
    rt.RED.hooks.remove = () => { throw failure('cleanup failed'); };
    const metrics = createFlowMetrics({
      RED: rt.RED,
      promClient,
      config: config({ level: 'flow' }),
      log: { error: (...args) => errors.push(args) },
      warnOnce() {},
      recordDroppedSeries() {},
      hasExporter: () => true
    });
    assert.equal(metrics.hooksActive(), false);
    assert.ok(errors.some(([message]) => /registration failed/.test(message)));
    assert.ok(errors.some(([message]) => /cleanup failed/.test(message)));
  }
});

test('hook removal failures are reported without escaping', () => {
  for (const useError of [true, false]) {
    const rt = runtime();
    const errors = [];
    const failure = (message) => useError ? new Error(message) : message;
    const metrics = createFlowMetrics({
      RED: rt.RED,
      promClient,
      config: config({ level: 'flow' }),
      log: { error: (...args) => errors.push(args) },
      warnOnce() {},
      recordDroppedSeries() {},
      hasExporter: () => true
    });
    rt.RED.hooks.remove = () => { throw failure('removal failed'); };
    rt.RED.events.removeListener = () => { throw failure('event removal failed'); };
    rt.RED.log.removeHandler = () => { throw failure('log removal failed'); };
    const callback = rt.hooks.get('onSend.redkern-prom-flows');
    const invalidEvents = new Proxy([], { get() { throw new Error('injected hook failure'); } });
    for (let count = 0; count < 100; count += 1) callback(invalidEvents);
    assert.equal(metrics.hooksActive(), false);
    assert.ok(errors.some(([message]) => /removal failed/.test(message)));
    assert.ok(errors.some(([message]) => /event removal failed/.test(message)));
    assert.ok(errors.some(([message]) => /log removal failed/.test(message)));
  }
});

test('flow-start hook catches failures while applying cardinality limits', async () => {
  const rt = runtime();
  const errors = [];
  const metrics = createFlowMetrics({
    RED: rt.RED,
    promClient,
    config: config({ level: 'flow', maxFlows: 1 }),
    log: { error: (...args) => errors.push(args) },
    warnOnce() {},
    recordDroppedSeries() { throw 'dropped-series counter failed'; },
    hasExporter: () => true
  });
  rt.events.emit('flows:started', { config: { flows: [{ id: 'tab', type: 'tab', label: 'Flow' }] } });
  assert.equal(metrics.hooksActive(), true);
  assert.ok(errors.some(([message]) => /dropped-series counter failed/.test(message)));
  assert.match(await metrics.metrics(), /redkern_prom_flows_hook_errors_total 1/);
});

test('sampled node duration honors configured random sampling and tolerates missing messages', async () => {
  const rt = runtime();
  const originalRandom = Math.random;
  let metrics;
  Math.random = () => 0.1;
  try {
    metrics = createFlowMetrics({
      RED: rt.RED,
      promClient,
      config: config({ sampleRate: 0.5 }),
      log: { error() {} },
      warnOnce() {},
      recordDroppedSeries() {},
      hasExporter: () => true
    });
    rt.events.emit('flows:started', { config: { flows: [{ id: 'tab', type: 'tab', label: 'Flow' }] } });
    const node = { id: 'node', type: 'function', z: 'tab', _flow: { id: 'tab', isGlobalFlow: false, parent: { isGlobalFlow: true } } };
    const sampledMessage = {};
    rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node }, msg: sampledMessage });
    Math.random = () => 0.9;
    rt.hooks.get('onReceive.redkern-prom-flows')({ destination: { node }, msg: {} });
    rt.hooks.get('onComplete.redkern-prom-flows')({ node: { node }, msg: sampledMessage });
    const text = await metrics.metrics();
    assert.match(text, /nodered_flow_node_duration_seconds_count\{flow_id="tab",node_type="function"\} 1/);
  } finally {
    Math.random = originalRandom;
  }
});
