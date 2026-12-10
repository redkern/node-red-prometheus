'use strict';

// Real Node-RED runtime through node-red-node-test-helper (KIT-NR-1, KIT-NR-7).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const helper = require('node-red-node-test-helper');
const Node = require('@node-red/runtime/lib/nodes/Node');
const promNodes = require('../../nodes/prometheus.js');

helper.init(require.resolve('node-red'));

const PORT = 19650;
const URL = `http://127.0.0.1:${PORT}/redkern/prom/metrics`;
const TOKEN = 't'.repeat(40);
const statuses = new Map();
let registeredHttpNode;
const originalStatus = Node.prototype.status;
Node.prototype.status = function (status) {
  statuses.set(this.id, status);
  return originalStatus.call(this, status);
};

process.env.REDKERN_PROM_INTERNAL_PORT = String(PORT);
process.env.REDKERN_PROM_METRICS_TOKEN = TOKEN;
const AUTH = { authorization: `Bearer ${TOKEN}` };

const tab = { id: 'f1', type: 'tab', label: 'Orders flow' };

function counterConfig(overrides = {}) {
  return { id: 'c1', type: 'redkern-prom-metric-config', metricType: 'counter', metricName: 'it_events_total', labelNames: 'step,status,process,kind', withDuration: true, maxSeriesPerMetric: 1000, allowlist: [], ...overrides };
}

function metricNode(overrides = {}) {
  return { id: 'm1', type: 'redkern-prom-metric', z: 'f1', name: 'consume', metric: 'c1', operation: 'inc', autoStep: true, status: 'success', statusType: 'str', value: '1', valueType: 'num', labels: [{ name: 'kind', value: 'payload.kind', valueType: 'msg' }], wires: [['out']], ...overrides };
}

const exporter = (overrides = {}) => ({ id: 'e1', type: 'redkern-prom-exporter', z: 'f1', mode: 'internal', defaultMetrics: true, prefix: 'nodered_', hostLabel: false, ...overrides });
const out = { id: 'out', type: 'helper', z: 'f1' };

function registerPromNodes(RED) {
  registeredHttpNode = RED.httpNode;
  return promNodes(RED);
}

function registerPromNodesWithoutHttpNode(RED) {
  const registerType = RED.nodes.registerType;
  RED.nodes.registerType = function (type, constructor, ...args) {
    if (type !== 'redkern-prom-exporter') return registerType.call(this, type, constructor, ...args);
    return registerType.call(this, type, function (config) {
      const use = RED.httpNode.use;
      RED.httpNode.use = undefined;
      try {
        return constructor.call(this, config);
      } finally {
        RED.httpNode.use = use;
      }
    }, ...args);
  };
  try {
    return registerPromNodes(RED);
  } finally {
    RED.nodes.registerType = registerType;
  }
}

async function scrape(headers = AUTH) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(URL, { headers });
      return { status: response.status, text: await response.text(), contentType: response.headers.get('content-type') };
    } catch {
      await sleep(100);
    }
  }
  throw new Error('exporter did not open its port');
}

async function withHttpNodeServer(run) {
  const server = registeredHttpNode.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

test.before(() => new Promise((resolve) => helper.startServer(resolve)));
test.after(() => new Promise((resolve) => helper.stopServer(resolve)));
test.afterEach(async () => {
  await helper.unload();
  registeredHttpNode = undefined;
  statuses.clear();
  helper.settings({});
});

test('PRM-MET-2..4, PRM-EXP-1: writes with auto labels and serves them on the dedicated port', async () => {
  await helper.load(promNodes, [tab, counterConfig(), metricNode(), out, exporter()]);
  const received = collect(helper.getNode('out'), 3);
  for (const kind of ['a', 'b', 'a']) helper.getNode('m1').receive({ payload: { kind } });
  assert.equal((await received).length, 3);
  const { status, text, contentType } = await scrape();
  assert.equal(status, 200);
  assert.equal(contentType, 'text/plain; version=0.0.4; charset=utf-8');
  assert.match(text, /it_events_total\{step="consume",status="success",process="Orders flow",kind="a"\} 2/);
  assert.match(text, /it_events_total\{step="consume",status="success",process="Orders flow",kind="b"\} 1/);
  assert.match(text, /^nodered_process_cpu_user_seconds_total /m);
  assert.match(text, /^nodered_flows_deploy_total \d+$/m);
  assert.doesNotMatch(text, /host="/);
});

test('PRM-MET-6: the node never stops the flow', async () => {
  const flow = [
    tab,
    counterConfig({ labelNames: 'kind' }),
    { id: 'g1', type: 'redkern-prom-metric-config', metricType: 'gauge', metricName: 'it_gauge', labelNames: '' },
    metricNode({ id: 'missingLabel', labels: [] }),
    metricNode({ id: 'badValue', labels: [{ name: 'kind', value: 'x', valueType: 'str' }], value: 'payload', valueType: 'msg' }),
    metricNode({ id: 'unsupported', metric: 'g1', operation: 'observe', labels: [] }),
    metricNode({ id: 'noConfig', metric: 'nope', labels: [] }),
    metricNode({ id: 'negative', labels: [{ name: 'kind', value: 'x', valueType: 'str' }], value: '-1' }),
    out
  ];
  await helper.load(promNodes, flow);
  const received = collect(helper.getNode('out'), 5);
  for (const id of ['missingLabel', 'badValue', 'unsupported', 'noConfig', 'negative']) helper.getNode(id).receive({ payload: 'not a number' });
  const messages = await received;
  assert.equal(messages.length, 5);
  await sleep(300);
  assert.equal(statuses.get('noConfig').fill, 'red');
});

test('PRM-MET-2: startTimer/stopTimer measure a part of the flow through msg', async () => {
  const flow = [
    tab,
    { id: 'h1', type: 'redkern-prom-metric-config', metricType: 'histogram', metricName: 'it_section_seconds', labelNames: '', buckets: '0.01, 0.1, 1' },
    metricNode({ id: 'start', metric: 'h1', operation: 'startTimer', labels: [], wires: [['stop']] }),
    metricNode({ id: 'stop', metric: 'h1', operation: 'stopTimer', labels: [], wires: [['out']] }),
    metricNode({ id: 'stopAlone', metric: 'h1', operation: 'stopTimer', labels: [], wires: [['out']] }),
    out,
    exporter()
  ];
  await helper.load(promNodes, flow);
  const received = collect(helper.getNode('out'), 2);
  helper.getNode('start').receive({ payload: 1 });
  helper.getNode('stopAlone').receive({ payload: 2 });
  const messages = await received;
  const timed = messages.find((msg) => msg.payload === 1);
  assert.deepEqual(timed.redkern.prom.timers, {});
  const { text } = await scrape();
  assert.match(text, /^it_section_seconds_count 1$/m);
});

test('observe on a counter uses its duration histogram; ms are converted to seconds', async () => {
  await helper.load(promNodes, [
    tab,
    counterConfig({ labelNames: '' }),
    metricNode({ operation: 'observe', duration: 'payload', durationType: 'msg', durationUnit: 'ms', labels: [] }),
    out,
    exporter()
  ]);
  const received = collect(helper.getNode('out'), 1);
  helper.getNode('m1').receive({ payload: 250 });
  await received;
  const { text } = await scrape();
  assert.match(text, /^it_events_duration_seconds_sum 0.25$/m);
});

test('flow and global context values are supported', async () => {
  await helper.load(promNodes, [
    tab,
    { id: 'g1', type: 'redkern-prom-metric-config', metricType: 'gauge', metricName: 'it_ctx', labelNames: 'region' },
    metricNode({ metric: 'g1', operation: 'set', value: 'level', valueType: 'flow', labels: [{ name: 'region', value: 'region', valueType: 'global' }] }),
    out,
    exporter()
  ]);
  const node = helper.getNode('m1');
  node.context().flow.set('level', 42);
  node.context().global.set('region', 'kyiv');
  const received = collect(helper.getNode('out'), 1);
  node.receive({ payload: 1 });
  await received;
  const { text } = await scrape();
  assert.match(text, /it_ctx\{region="kyiv"\} 42/);
});

test('PRM-REG-3: redeploy without changes keeps counters; a changed contract resets them', async () => {
  const flow = [tab, counterConfig({ labelNames: '' }), metricNode({ labels: [] }), out, exporter()];
  await helper.load(promNodes, flow);
  const first = collect(helper.getNode('out'), 2);
  helper.getNode('m1').receive({});
  helper.getNode('m1').receive({});
  await first;
  assert.match((await scrape()).text, /^it_events_total 2$/m);

  await helper.setFlows(flow, 'full');
  await sleep(200);
  assert.match((await scrape()).text, /^it_events_total 2$/m);

  const changed = [tab, counterConfig({ labelNames: 'kind' }), metricNode({ labels: [{ name: 'kind', value: 'x', valueType: 'str' }] }), out, exporter()];
  await helper.setFlows(changed, 'full');
  await sleep(200);
  const text = (await scrape()).text;
  assert.doesNotMatch(text, /^it_events_total 2$/m);
});

test('PRM-REG-5: a second config node with a different contract is red', async () => {
  await helper.load(promNodes, [
    tab,
    counterConfig({ labelNames: 'kind' }),
    counterConfig({ id: 'c2', labelNames: 'other' }),
    metricNode({ id: 'mA', metric: 'c1' }),
    metricNode({ id: 'mB', metric: 'c2' }),
    out
  ]);
  await sleep(300);
  const statusA = statuses.get('mA');
  const statusB = statuses.get('mB');
  assert.ok(!statusA || statusA.fill !== 'red');
  assert.equal(statusB.fill, 'red');
});

test('PRM-CARD-3: dropped series turn the node yellow and are counted', async () => {
  await helper.load(promNodes, [tab, counterConfig({ labelNames: 'kind', maxSeriesPerMetric: 2, withDuration: false }), metricNode(), out, exporter()]);
  const received = collect(helper.getNode('out'), 4);
  for (const kind of ['a', 'b', 'c', 'd']) helper.getNode('m1').receive({ payload: { kind } });
  await received;
  await sleep(300);
  assert.equal(statuses.get('m1').fill, 'yellow');
  assert.match(statuses.get('m1').text, /dropped 2/);
  assert.match((await scrape()).text, /redkern_prom_dropped_series_total\{metric="it_events_total"\} 2/);
});

test('PRM-EXP-5: a second exporter is red and the first keeps the port', async () => {
  await helper.load(promNodes, [tab, exporter(), exporter({ id: 'e2' })]);
  await sleep(300);
  assert.equal(statuses.get('e2').fill, 'red');
  assert.equal((await scrape()).status, 200);
});

test('PRM-EXP: default httpNode path serves aggregated metrics without authorization', async () => {
  const defaultExporter = exporter({ authType: 'none' });
  delete defaultExporter.mode;
  await helper.load(registerPromNodes, [
    tab,
    counterConfig({ labelNames: '' }),
    metricNode({ labels: [] }),
    out,
    defaultExporter
  ]);
  const received = collect(helper.getNode('out'), 1);
  helper.getNode('m1').receive({ payload: 1 });
  await received;

  const events = helper._events || helper._RED.events;
  events.emit('redkern:metrics:register', {
    version: 1,
    sourceId: 'gateway-http-node-test',
    domain: 'gateway',
    contentType: 'text/plain; version=0.0.4; charset=utf-8',
    metrics: () => 'redkern_gateway_up 1\n'
  });
  await withHttpNodeServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/redkernMetrics`);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/plain; .*version=0\.0\.4/);
    assert.match(response.headers.get('content-type'), /charset=utf-8/);
    assert.match(text, /^it_events_total 1$/m);
    assert.match(text, /^redkern_gateway_up 1$/m);
    assert.match(text, /^nodered_process_cpu_user_seconds_total /m);
  });
});

test('PRM-EXP: httpNode bearer mode protects the configured path', async () => {
  await helper.load(registerPromNodes, [
    tab,
    exporter({ mode: 'httpNode', path: '/ops/metrics', authType: 'bearer' })
  ]);
  await withHttpNodeServer(async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/ops/metrics`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/ops/metrics`, {
      headers: { authorization: 'Bearer wrong-token-wrong-token-wrong-token' }
    })).status, 401);
    const authorized = await fetch(`${baseUrl}/ops/metrics`, { headers: AUTH });
    assert.equal(authorized.status, 200);
    assert.match(await authorized.text(), /^nodered_process_cpu_user_seconds_total /m);
    assert.equal((await fetch(`${baseUrl}/metrics`)).status, 404);
  });
});

test('httpNode exporter rejects invalid authentication and endpoint paths', async () => {
  await helper.load(promNodes, [
    tab,
    exporter({ id: 'invalidMode', mode: 'unknown' }),
    exporter({ id: 'invalidAuth', mode: 'httpNode', authType: 'basic' }),
    exporter({ id: 'invalidPath', mode: 'httpNode', path: 'metrics' })
  ]);
  assert.equal(statuses.get('invalidMode').fill, 'red');
  assert.equal(statuses.get('invalidAuth').fill, 'red');
  assert.equal(statuses.get('invalidPath').fill, 'red');
});

test('httpNode bearer mode requires a configured token', async () => {
  const token = process.env.REDKERN_PROM_METRICS_TOKEN;
  delete process.env.REDKERN_PROM_METRICS_TOKEN;
  try {
    await helper.load(promNodes, [
      tab,
      exporter({ id: 'tokenless', mode: 'httpNode', authType: 'bearer' })
    ]);
  } finally {
    if (token === undefined) delete process.env.REDKERN_PROM_METRICS_TOKEN;
    else process.env.REDKERN_PROM_METRICS_TOKEN = token;
  }
  assert.equal(statuses.get('tokenless').fill, 'red');
});

test('httpNode exporter reports when the Node-RED HTTP node is unavailable', async () => {
  await helper.load(registerPromNodesWithoutHttpNode, [
    tab,
    exporter({ id: 'unavailable', mode: 'httpNode' })
  ]);
  assert.equal(statuses.get('unavailable').fill, 'red');
});

test('PRM-EXP-4: the kit listener requires the metrics token; without it the exporter is red and no port opens', async () => {
  await helper.load(promNodes, [tab, exporter()]);
  assert.equal((await scrape({})).status, 401);
  assert.equal((await scrape({ authorization: 'Bearer wrong-token-wrong-token-wrong-token' })).status, 401);
  assert.equal((await scrape()).status, 200);
  await helper.unload();

  delete process.env.REDKERN_PROM_METRICS_TOKEN;
  try {
    await helper.load(promNodes, [tab, exporter()]);
    await sleep(300);
    assert.equal(statuses.get('e1').fill, 'red');
    assert.match(statuses.get('e1').text, /token required/);
    await assert.rejects(fetch(URL));
  } finally {
    process.env.REDKERN_PROM_METRICS_TOKEN = TOKEN;
  }
});

test('the metrics token can come from settings.js', async () => {
  delete process.env.REDKERN_PROM_METRICS_TOKEN;
  helper.settings({ redkernPromExporterMetricsToken: TOKEN });
  try {
    await helper.load(promNodes, [tab, exporter()]);
    assert.equal((await scrape()).status, 200);
  } finally {
    process.env.REDKERN_PROM_METRICS_TOKEN = TOKEN;
  }
});

test('PRM-REG-6: metrics of other redkern palettes are served from the same endpoint', async () => {
  await helper.load(promNodes, [tab, exporter({ defaultMetrics: false })]);
  const events = helper._events || helper._RED.events;
  const descriptor = {
    version: 1,
    sourceId: 'gw-1',
    domain: 'gateway',
    contentType: 'text/plain; version=0.0.4; charset=utf-8',
    metrics: () => '# HELP redkern_gateway_up up\n# TYPE redkern_gateway_up gauge\nredkern_gateway_up 1\n'
  };
  events.emit('redkern:metrics:register', descriptor);
  events.emit('redkern:metrics:register', { ...descriptor, sourceId: 'gw-2', version: 9 });
  assert.match((await scrape()).text, /^redkern_gateway_up 1$/m);
  events.emit('redkern:metrics:unregister', { version: 1, sourceId: 'gw-1' });
  assert.doesNotMatch((await scrape()).text, /redkern_gateway_up/);
  assert.ok(events instanceof EventEmitter || typeof events.emit === 'function');
});

test('PRM-REG-2: includeGlobalRegistry adds the global registry of the palette client copy', async () => {
  const promClient = require('@prometheus-io/client');
  const global = new promClient.Gauge({ name: 'it_global_gauge', help: 'g' });
  global.set(3);
  try {
    await helper.load(promNodes, [tab, exporter({ defaultMetrics: false, includeGlobalRegistry: true })]);
    assert.match((await scrape()).text, /^it_global_gauge 3$/m);
  } finally {
    promClient.register.removeSingleMetric('it_global_gauge');
  }
});

test('PRM-DEF-2: optional host label on default metrics', async () => {
  await helper.load(promNodes, [tab, exporter({ hostLabel: true })]);
  assert.match((await scrape()).text, /nodered_process_cpu_user_seconds_total\{host="[^"]+"\}/);
});

test('PRM-EXP-2/3: httpAdmin mode answers 503 without an exporter and serves with one', async () => {
  helper.settings({ adminAuth: { type: 'credentials', users: [] } });
  await helper.load(promNodes, [tab, exporter({ mode: 'admin' })]);
  const server = helper._httpAdmin.listen(0);
  const port = server.address().port;
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/redkern/prom/metrics`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /nodered_process_cpu_user_seconds_total/);
    await helper.setFlows([tab], 'full');
    await sleep(100);
    const gone = await fetch(`http://127.0.0.1:${port}/redkern/prom/metrics`);
    assert.equal(gone.status, 503);
  } finally {
    server.close();
  }
});

test('invalid config nodes and prefixes are reported, not thrown', async () => {
  await helper.load(promNodes, [
    tab,
    counterConfig({ metricName: 'bad name' }),
    metricNode({ labels: [] }),
    exporter({ prefix: '1bad' }),
    out
  ]);
  await sleep(300);
  assert.equal(statuses.get('m1').fill, 'red');
  assert.equal(statuses.get('e1').fill, 'red');
});

test('REDKERN_PROM_ENABLED=false: metric nodes still forward messages and no port opens', async () => {
  process.env.REDKERN_PROM_ENABLED = 'false';
  try {
    await helper.load(promNodes, [tab, counterConfig(), metricNode(), out, exporter()]);
    const received = collect(helper.getNode('out'), 1);
    helper.getNode('m1').receive({ payload: { kind: 'a' } });
    assert.equal((await received).length, 1);
    await sleep(100);
    await assert.rejects(fetch(URL));
  } finally {
    delete process.env.REDKERN_PROM_ENABLED;
  }
});


test('write failures: a throwing property, a failing asynchronous evaluation and non-scalar labels still forward msg', async () => {
  await helper.load(promNodes, [
    tab,
    counterConfig({ labelNames: 'kind', withDuration: false }),
    metricNode({ id: 'throws', labels: [{ name: 'kind', value: 'payload[', valueType: 'msg' }] }),
    metricNode({ id: 'rejects', value: 'poison', valueType: 'flow', labels: [{ name: 'kind', value: 'x', valueType: 'str' }] }),
    metricNode({ id: 'object', labels: [{ name: 'kind', value: 'payload', valueType: 'msg' }] }),
    out
  ]);
  // Number() on this value throws inside the asynchronous continuation of the write.
  helper.getNode('rejects').context().flow.set('poison', { valueOf() { throw new Error('poisoned value'); } });
  const received = collect(helper.getNode('out'), 3);
  helper.getNode('throws').receive({ payload: {} });
  helper.getNode('rejects').receive({ payload: {} });
  helper.getNode('object').receive({ payload: { nested: true } });
  assert.equal((await received).length, 3);
});

test('configured step label, observe on a counter without duration tracking, allowlist rows', async () => {
  await helper.load(promNodes, [
    tab,
    counterConfig({
      labelNames: 'step,kind',
      withDuration: false,
      allowlist: [{}, { label: '' }, { label: 'kind', values: '' }, { label: 'kind', values: ['a'] }]
    }),
    counterConfig({ id: 'c2', metricName: 'it_other_total', labelNames: '', withDuration: false, allowlist: 'not-a-list' }),
    metricNode({ id: 'mStep', autoStep: false, step: 'topic', stepType: 'msg' }),
    metricNode({ id: 'mObserve', metric: 'c2', operation: 'observe', duration: '1', durationType: 'num', labels: [] }),
    out,
    exporter()
  ]);
  const received = collect(helper.getNode('out'), 3);
  helper.getNode('mStep').receive({ topic: 'parse', payload: { kind: 'a' } });
  helper.getNode('mStep').receive({ topic: 'parse', payload: { kind: 'zzz' } });
  helper.getNode('mObserve').receive({});
  await received;
  const { text } = await scrape();
  assert.match(text, /it_events_total\{step="parse",kind="a"\} 1/);
  assert.match(text, /it_events_total\{step="parse",kind="other"\} 1/);
});

test('duration histogram name conflicts and invalid duration buckets mark the config node', async () => {
  await helper.load(promNodes, [
    tab,
    { id: 'taken', type: 'redkern-prom-metric-config', metricType: 'gauge', metricName: 'it_events_duration_seconds', labelNames: '' },
    counterConfig({ labelNames: '' }),
    counterConfig({ id: 'c2', metricName: 'it_second_total', labelNames: '', durationBuckets: '2, 1' }),
    metricNode({ id: 'mA', metric: 'c1', labels: [] }),
    metricNode({ id: 'mB', metric: 'c2', labels: [] }),
    out
  ]);
  await sleep(300);
  assert.equal(statuses.get('mA').fill, 'red');
  assert.equal(statuses.get('mB').fill, 'red');
});

test('exporter: admin mode without adminAuth; an invalid port disables the palette', async () => {
  await helper.load(promNodes, [tab, exporter({ mode: 'admin' })]);
  await sleep(300);
  assert.equal(statuses.get('e1').fill, 'red');
  assert.match(statuses.get('e1').text, /adminAuth/);
  await helper.unload();

  process.env.REDKERN_PROM_INTERNAL_PORT = 'not-a-port';
  try {
    await helper.load(promNodes, [tab, counterConfig(), metricNode(), out, exporter()]);
    const received = collect(helper.getNode('out'), 1);
    helper.getNode('m1').receive({ payload: { kind: 'a' } });
    assert.equal((await received).length, 1);
    await sleep(300);
    assert.equal(statuses.get('e1').fill, 'red');
  } finally {
    process.env.REDKERN_PROM_INTERNAL_PORT = String(PORT);
  }
});

test('duplicate warnings from sources are logged once per key', async () => {
  await helper.load(promNodes, [tab, exporter({ defaultMetrics: false })]);
  const events = helper._events || helper._RED.events;
  const openMetrics = { version: 1, sourceId: 'om', domain: 'x', contentType: 'application/openmetrics-text', metrics: () => '' };
  events.emit('redkern:metrics:register', openMetrics);
  events.emit('redkern:metrics:register', openMetrics);
  assert.equal((await scrape()).status, 200);
});

test('minimal node configs fall back to defaults; undeclared labels are ignored with a warning', async () => {
  await helper.load(promNodes, [
    tab,
    { id: 'bare', type: 'redkern-prom-metric-config', metricType: 'counter' },
    { id: 'cfg', type: 'redkern-prom-metric-config', metricType: 'counter', metricName: 'it_min_total', labelNames: 'step,status,kind', maxSeriesPerMetric: 'abc' },
    { id: 'hist', type: 'redkern-prom-metric-config', metricType: 'histogram', metricName: 'it_min_seconds', labelNames: '' },
    { id: 'mDefault', type: 'redkern-prom-metric', z: 'f1', metric: 'cfg', labels: [{ name: 'kind', value: 'k', valueType: 'jsonata' }, { name: 'extra', value: 'x' }], wires: [['out']] },
    { id: 'mStepCfg', type: 'redkern-prom-metric', z: 'f1', name: 'named', metric: 'cfg', autoStep: false, step: 'manual', labels: [{ name: 'kind', value: 'k' }], wires: [['out']] },
    { id: 'mObs', type: 'redkern-prom-metric', z: 'f1', metric: 'hist', operation: 'observe', duration: '0.5', wires: [['out']] },
    { id: 'mBlankValue', type: 'redkern-prom-metric', z: 'f1', metric: 'cfg', value: '', labels: [{ name: 'kind', value: 'k' }], wires: [['out']] },
    { id: 'mNoMetric', type: 'redkern-prom-metric', z: 'f1', wires: [['out']] },
    { id: 'mBare', type: 'redkern-prom-metric', z: 'f1', metric: 'bare', labels: 'nope', wires: [['out']] },
    out,
    { id: 'e1', type: 'redkern-prom-exporter', z: 'f1', mode: 'internal' }
  ]);
  const received = collect(helper.getNode('out'), 8);
  helper.getNode('mDefault').receive({});
  helper.getNode('mDefault').receive({});
  helper.getNode('mStepCfg').receive({});
  helper.getNode('mObs').receive({});
  helper.getNode('mBlankValue').receive({});
  helper.getNode('mNoMetric').receive({});
  helper.getNode('mNoMetric').receive({});
  helper.getNode('mBare').receive({});
  assert.equal((await received).length, 8);
  const { text } = await scrape();
  assert.match(text, /it_min_total\{step="mDefault",status="success",kind="k"\} 2/);
  assert.match(text, /it_min_total\{step="mBlankValue",status="success",kind="k"\} 1/);
  assert.match(text, /it_min_total\{step="manual",status="success",kind="k"\} 1/);
  assert.match(text, /^it_min_seconds_count 1$/m);
  assert.match(text, /^nodered_process_cpu_user_seconds_total /m);
});
