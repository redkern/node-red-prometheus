'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');
const promNodes = require('../../nodes/prometheus.js');
const functionNode = require('@node-red/nodes/core/function/10-function.js');
const { getPalette } = require('../../lib/palette.js');

helper.init(require.resolve('node-red'));

const PORT = 19651;
const TOKEN = 'f'.repeat(40);
const URL = `http://127.0.0.1:${PORT}/redkern/prom/metrics`;
const priorEnv = {
  enabled: process.env.REDKERN_PROM_FLOWS_ENABLED,
  level: process.env.REDKERN_PROM_FLOWS_LEVEL,
  sampleRate: process.env.REDKERN_PROM_FLOWS_SAMPLE_RATE,
  port: process.env.REDKERN_PROM_INTERNAL_PORT,
  token: process.env.REDKERN_PROM_METRICS_TOKEN
};
process.env.REDKERN_PROM_FLOWS_ENABLED = 'true';
process.env.REDKERN_PROM_FLOWS_LEVEL = 'node';
process.env.REDKERN_PROM_FLOWS_SAMPLE_RATE = '1';
process.env.REDKERN_PROM_INTERNAL_PORT = String(PORT);
process.env.REDKERN_PROM_METRICS_TOKEN = TOKEN;

const auth = { authorization: `Bearer ${TOKEN}` };
const registry = helper._registryUtil;
const originalRegistryInit = registry.init;
let registeredRED;

function registerPromNodes(RED) {
  registeredRED = RED;
  return promNodes(RED);
}
const tab = (id, label) => ({ id, type: 'tab', label });
const fn = (id, z, next) => ({
  id, z, type: 'function', func: 'msg.payload = msg.payload + 1; return msg;',
  wires: [[next]], x: 200, y: 100
});
const output = (id, z) => ({ id, z, type: 'helper', x: 400, y: 100 });
const exporter = { id: 'exporter', type: 'redkern-prom-exporter', z: 'tab-1', mode: 'internal', defaultMetrics: false };

async function scrape() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(URL, { headers: auth });
      return { status: response.status, text: await response.text() };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('flow metrics exporter did not open');
}

function collect(node, count) {
  return new Promise((resolve) => {
    const messages = [];
    node.on('input', (msg) => {
      messages.push(msg);
      if (messages.length === count) resolve(messages);
    });
  });
}

function errorNodes(RED) {
  RED.nodes.registerType('flow-metrics-done-error', function (config) {
    RED.nodes.createNode(this, config);
    this.on('input', (_msg, _send, done) => done(new Error('done error')));
  });
  RED.nodes.registerType('flow-metrics-node-error', function (config) {
    RED.nodes.createNode(this, config);
    this.on('input', (msg, _send, done) => {
      this.error(new Error('node error'), msg);
      done();
    });
  });
}

test.before(() => {
  // node-red-node-test-helper's Node-RED 5 runtime mock omits runtime.hooks; real Node-RED includes it.
  registry.init = (runtime) => originalRegistryInit({ ...runtime, hooks: helper._RED.hooks });
  return new Promise((resolve) => helper.startServer(resolve));
});
test.after(async () => {
  await helper.unload();
  await new Promise((resolve) => helper.stopServer(resolve));
  registry.init = originalRegistryInit;
  restoreEnv('REDKERN_PROM_FLOWS_ENABLED', priorEnv.enabled);
  restoreEnv('REDKERN_PROM_FLOWS_LEVEL', priorEnv.level);
  restoreEnv('REDKERN_PROM_FLOWS_SAMPLE_RATE', priorEnv.sampleRate);
  restoreEnv('REDKERN_PROM_INTERNAL_PORT', priorEnv.port);
  restoreEnv('REDKERN_PROM_METRICS_TOKEN', priorEnv.token);
});
test.afterEach(async () => {
  await helper.unload();
  if (registeredRED) getPalette(registeredRED).flowMetrics.stop();
  registeredRED = undefined;
  helper.settings({});
});

test('PRM-FLW-3, PRM-FLW-7, PRM-FLW-8, PRM-FLW-9, PRM-FLW-10, PRM-FLW-11, PRM-FLW-12, PRM-FLW-13, PRM-FLW-29: hooks collect flow metrics', async () => {
  await helper.load([registerPromNodes, functionNode], [
    tab('tab-1', 'Orders'),
    tab('tab-2', 'Returns'),
    fn('fn-1', 'tab-1', 'out-1'),
    fn('fn-2', 'tab-2', 'out-2'),
    output('out-1', 'tab-1'),
    output('out-2', 'tab-2'),
    exporter
  ]);
  const RED = helper._RED;
  assert.equal(RED.hooks.has('onSend.redkern-prom-flows'), true);
  assert.equal(RED.hooks.has('onReceive.redkern-prom-flows'), true);
  assert.equal(RED.hooks.has('onComplete.redkern-prom-flows'), true);

  const received = Promise.all([
    collect(helper.getNode('out-1'), 1),
    collect(helper.getNode('out-2'), 1)
  ]);
  helper.getNode('fn-1').receive({ payload: 1 });
  helper.getNode('fn-2').receive({ payload: 3 });
  const [orders, returns] = await received;
  assert.equal(orders[0].payload, 2);
  assert.equal(returns[0].payload, 4);

  const { status, text } = await scrape();
  assert.equal(status, 200);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="tab-2",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_sent_total\{flow_id="tab-1"\} 1/);
  assert.match(text, /nodered_flow_info\{flow_id="tab-1",flow_name="Orders",folder="",disabled="false"\} 1/);
  assert.match(text, /nodered_flow_node_duration_seconds_count\{flow_id="tab-1",node_type="function"\} 1/);
  assert.match(text, /redkern_prom_flows_enabled 1/);
});

test('PRM-FLW-16: subflow instances resolve to their containing tabs', async () => {
  const subflow = {
    id: 'subflow-1',
    type: 'subflow',
    name: 'Shared',
    env: [],
    meta: {},
    color: '#DDAA99',
    in: [{ wires: [{ id: 'sub-fn', port: 0 }] }],
    out: [{ wires: [{ id: 'sub-fn', port: 0 }] }]
  };
  await helper.load([registerPromNodes, functionNode], [
    tab('sub-tab-1', 'One'),
    tab('sub-tab-2', 'Two'),
    subflow,
    { id: 'sub-fn', type: 'function', z: 'subflow-1', func: 'return msg;', wires: [[]], x: 200, y: 100 },
    { id: 'instance-1', type: 'subflow:subflow-1', z: 'sub-tab-1', wires: [['sub-output-1']], x: 200, y: 100 },
    { id: 'instance-2', type: 'subflow:subflow-1', z: 'sub-tab-2', wires: [['sub-output-2']], x: 200, y: 100 },
    output('sub-output-1', 'sub-tab-1'),
    output('sub-output-2', 'sub-tab-2'),
    exporter
  ]);
  const received = Promise.all([
    collect(helper.getNode('sub-output-1'), 1),
    collect(helper.getNode('sub-output-2'), 1)
  ]);
  assert.ok(helper.getNode('instance-1'), JSON.stringify(helper._logSpy.getCalls().map((call) => call.args[0])));
  assert.ok(helper.getNode('instance-2'), JSON.stringify(helper._logSpy.getCalls().map((call) => call.args[0])));
  helper.getNode('instance-1').receive({ payload: 'one' });
  helper.getNode('instance-2').receive({ payload: 'two' });
  await received;

  const { text } = await scrape();
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="sub-tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="sub-tab-2",node_type="function"\} 1/);
});

test('PRM-FLW-16: nested subflow instances resolve to their containing tabs', async () => {
  const innerSubflow = {
    id: 'inner-subflow',
    type: 'subflow',
    name: 'Inner',
    env: [],
    meta: {},
    color: '#DDAA99',
    in: [{ wires: [{ id: 'inner-function', port: 0 }] }],
    out: [{ wires: [{ id: 'inner-function', port: 0 }] }]
  };
  const outerSubflow = {
    id: 'outer-subflow',
    type: 'subflow',
    name: 'Outer',
    env: [],
    meta: {},
    color: '#DDAA99',
    in: [{ wires: [{ id: 'inner-instance', port: 0 }] }],
    out: [{ wires: [{ id: 'inner-instance', port: 0 }] }]
  };
  await helper.load([registerPromNodes, functionNode], [
    tab('nested-tab-1', 'Nested One'),
    tab('nested-tab-2', 'Nested Two'),
    innerSubflow,
    outerSubflow,
    { id: 'inner-function', type: 'function', z: 'inner-subflow', func: 'return msg;', wires: [[]], x: 200, y: 100 },
    { id: 'inner-instance', type: 'subflow:inner-subflow', z: 'outer-subflow', wires: [[]], x: 200, y: 100 },
    { id: 'outer-instance-1', type: 'subflow:outer-subflow', z: 'nested-tab-1', wires: [['nested-output-1']], x: 200, y: 100 },
    { id: 'outer-instance-2', type: 'subflow:outer-subflow', z: 'nested-tab-2', wires: [['nested-output-2']], x: 200, y: 100 },
    output('nested-output-1', 'nested-tab-1'),
    output('nested-output-2', 'nested-tab-2'),
    { ...exporter, id: 'nested-exporter', z: 'nested-tab-1' }
  ]);
  const received = Promise.all([
    collect(helper.getNode('nested-output-1'), 1),
    collect(helper.getNode('nested-output-2'), 1)
  ]);
  helper.getNode('outer-instance-1').receive({ payload: 'one' });
  helper.getNode('outer-instance-2').receive({ payload: 'two' });
  await received;

  const { text } = await scrape();
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="nested-tab-1",node_type="function"\} 1/);
  assert.match(text, /nodered_flow_messages_received_total\{flow_id="nested-tab-2",node_type="function"\} 1/);
});

test('PRM-FLW-5: done(err) and node.error are counted once each', async () => {
  await helper.load([registerPromNodes, errorNodes], [
    tab('error-tab', 'Errors'),
    { id: 'done-error', type: 'flow-metrics-done-error', z: 'error-tab', wires: [], x: 200, y: 100 },
    { id: 'node-error', type: 'flow-metrics-node-error', z: 'error-tab', wires: [], x: 200, y: 200 },
    exporter
  ]);
  helper.getNode('done-error').receive({ payload: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  let { text } = await scrape();
  assert.match(text, /nodered_flow_errors_total\{flow_id="error-tab",node_type="other"\} 1/);
  helper.getNode('node-error').receive({ payload: 2 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  ({ text } = await scrape());
  assert.match(text, /nodered_flow_errors_total\{flow_id="error-tab",node_type="other"\} 2/);
});

test('PRM-FLW-1: invalid flow configuration disables only flow metrics', async () => {
  const previousSampleRate = process.env.REDKERN_PROM_FLOWS_SAMPLE_RATE;
  process.env.REDKERN_PROM_FLOWS_SAMPLE_RATE = '1.1';
  try {
    await helper.load([registerPromNodes], [
      tab('invalid-tab', 'Invalid settings'),
      { ...exporter, id: 'invalid-exporter', z: 'invalid-tab' }
    ]);
    const { status, text } = await scrape();
    assert.equal(status, 200);
    assert.match(text, /redkern_prom_flows_enabled 0/);
  } finally {
    restoreEnv('REDKERN_PROM_FLOWS_SAMPLE_RATE', previousSampleRate);
  }
});

test('PRM-FLW-18: overflow flows map to other and increment shared dropped-series metrics', async () => {
  const previousMaxFlows = process.env.REDKERN_PROM_FLOWS_MAX_FLOWS;
  process.env.REDKERN_PROM_FLOWS_MAX_FLOWS = '2';
  try {
    await helper.load([registerPromNodes, functionNode], [
      tab('over-1', 'Tracked'),
      tab('over-2', 'Overflow'),
      fn('over-fn-1', 'over-1', 'over-out-1'),
      fn('over-fn-2', 'over-2', 'over-out-2'),
      output('over-out-1', 'over-1'),
      output('over-out-2', 'over-2'),
      { ...exporter, id: 'overflow-exporter', z: 'over-1' }
    ]);
    const received = collect(helper.getNode('over-out-2'), 1);
    helper.getNode('over-fn-2').receive({ payload: 1 });
    await received;
    const { text } = await scrape();
    assert.match(text, /nodered_flow_messages_received_total\{flow_id="other",node_type="function"\} 1/);
    assert.match(text, /redkern_prom_dropped_series_total\{metric="nodered_flow_info"\} 1/);
  } finally {
    restoreEnv('REDKERN_PROM_FLOWS_MAX_FLOWS', previousMaxFlows);
  }
});

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
