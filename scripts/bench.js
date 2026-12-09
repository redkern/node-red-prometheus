'use strict';

// Benchmark for the two hot paths of the palette:
//   1. per-message cost of redkern-prom-metric inside a real Node-RED runtime, against a bare pass-through node;
//   2. render time of /metrics for a realistic registry plus other redkern palettes as sources.
// PRM-FLW-21, PRM-FLW-23, PRM-FLW-25: compare flow-hook overhead and sampled-duration cost.
//
// Usage: npm run bench            (BENCH_MESSAGES, BENCH_SERIES, BENCH_SOURCES tune the size)
//        npm run bench:heap       (BENCH_HEAP_MESSAGES tunes the message count)
// Optional gates for CI: BENCH_MAX_OVERHEAD_US, BENCH_MAX_RENDER_MS, and flow-hook overhead over no-op hooks.

const { performance } = require('node:perf_hooks');
const helper = require('node-red-node-test-helper');
const promNodes = require('../nodes/prometheus.js');

const MESSAGES = Number(process.env.BENCH_MESSAGES || 50000);
const BATCH = 500;
const SERIES = Number(process.env.BENCH_SERIES || 10000);
const SOURCES = Number(process.env.BENCH_SOURCES || 3);
const ROUNDS = Number(process.env.BENCH_ROUNDS || 5);
const FLOW_MESSAGES = Number(process.env.BENCH_FLOW_MESSAGES || 1000000);
const FLOW_ROUNDS = Number(process.env.BENCH_FLOW_ROUNDS || 3);
const HEAP_MESSAGES = Number(process.env.BENCH_HEAP_MESSAGES || 10000000);
const HEAP_SAMPLE_INTERVAL = Number(process.env.BENCH_HEAP_SAMPLE_INTERVAL || 1000000);
const HEAP_MAX_GROWTH_BYTES = Number(process.env.BENCH_HEAP_MAX_GROWTH_MB || 16) * 1024 * 1024;

helper.init(require.resolve('node-red'));
const registryUtil = helper._registryUtil;
const originalRegistryInit = registryUtil?.init;
const nodeMethodNames = ['log', 'status', 'warn', 'error', 'debug', 'trace', 'send'];
const originalNodeMethodDescriptors = new Map(nodeMethodNames.map((name) => [
  name,
  Object.getOwnPropertyDescriptor(helper._NodePrototype, name)
]));
if (originalRegistryInit) {
  // node-red-node-test-helper's Node-RED 5 mock omits runtime.hooks; the real runtime exposes it.
  registryUtil.init = (runtime) => originalRegistryInit({ ...runtime, hooks: helper._RED.hooks });
}
let registeredRED;
let activeScenario;

function restoreNodeInstrumentation(nodes = []) {
  const instrumentedSend = helper._NodePrototype.send;
  helper._sandbox.restore();
  for (const [name, descriptor] of originalNodeMethodDescriptors) {
    Object.defineProperty(helper._NodePrototype, name, descriptor);
  }
  const originalSend = originalNodeMethodDescriptors.get('send').value;
  for (const node of nodes) {
    if (node.send === instrumentedSend) node.send = originalSend;
  }
}

function passNode(RED) {
  RED.nodes.registerType('bench-pass', function (config) {
    RED.nodes.createNode(this, config);
    this.on('input', (msg, send, done) => { send(msg); done(); });
  });
}

function registerPromNodes(RED) {
  registeredRED = RED;
  if (activeScenario.flowMode === 'noop') {
    RED.hooks.add('onSend.bench-noop', (_event) => {});
    RED.hooks.add('onReceive.bench-noop', (_event) => {});
    RED.hooks.add('onComplete.bench-noop', (_event) => {});
  }
  return promNodes(RED);
}

const tab = { id: 'f1', type: 'tab', label: 'bench' };
const sink = { id: 'sink', type: 'helper', z: 'f1' };
const chain = (count) => Array.from({ length: count }, (_, index) => ({
  id: `flow-${index}`,
  type: 'bench-pass',
  z: 'f1',
  x: 100 + index * 100,
  y: 100,
  wires: [[index === count - 1 ? 'sink' : `flow-${index + 1}`]]
}));

const HEAP_SCENARIO = {
  name: 'flow hooks level=node, sample=0.01, 1-node chain',
  nodes: chain(1),
  source: 'flow-0',
  flowMode: 'node',
  heapStress: true
};

const scenarios = [
  { name: 'baseline pass-through', nodes: [{ id: 'n1', type: 'bench-pass', z: 'f1', wires: [['sink']] }] },
  {
    name: 'counter inc, 4 labels (step, status, process, msg.kind)',
    nodes: [
      { id: 'c', type: 'redkern-prom-metric-config', metricType: 'counter', metricName: 'bench_events_total', labelNames: 'step,status,process,kind' },
      { id: 'n1', type: 'redkern-prom-metric', z: 'f1', name: 'consume', metric: 'c', operation: 'inc', value: '1', valueType: 'num', labels: [{ name: 'kind', value: 'kind', valueType: 'msg' }], wires: [['sink']] }
    ]
  },
  {
    name: 'histogram observe from msg, 2 labels',
    nodes: [
      { id: 'h', type: 'redkern-prom-metric-config', metricType: 'histogram', metricName: 'bench_latency_seconds', labelNames: 'step,kind', buckets: '0.005,0.01,0.05,0.1,0.5,1,5' },
      { id: 'n1', type: 'redkern-prom-metric', z: 'f1', name: 'latency', metric: 'h', operation: 'observe', duration: 'ms', durationType: 'msg', durationUnit: 'ms', labels: [{ name: 'kind', value: 'kind', valueType: 'msg' }], wires: [['sink']] }
    ]
  },
  {
    name: 'gauge set from flow context (async path)',
    nodes: [
      { id: 'g', type: 'redkern-prom-metric-config', metricType: 'gauge', metricName: 'bench_queue', labelNames: '' },
      { id: 'n1', type: 'redkern-prom-metric', z: 'f1', metric: 'g', operation: 'set', value: 'depth', valueType: 'flow', labels: [], wires: [['sink']] }
    ]
  },
  { name: 'flow hooks disabled, 10-node chain', nodes: chain(10), source: 'flow-0', flowMode: 'disabled' },
  { name: 'flow hooks no-op, 10-node chain', nodes: chain(10), source: 'flow-0', flowMode: 'noop' },
  { name: 'flow hooks level=flow, 10-node chain', nodes: chain(10), source: 'flow-0', flowMode: 'flow' },
  { name: 'flow hooks level=node, sample=0.01, 10-node chain', nodes: chain(10), source: 'flow-0', flowMode: 'node' }
];

async function runScenario(scenario, roundCount) {
  activeScenario = scenario;
  const previousEnv = Object.fromEntries([
    'REDKERN_PROM_FLOWS_ENABLED', 'REDKERN_PROM_FLOWS_LEVEL',
    'REDKERN_PROM_FLOWS_NODE_TYPES', 'REDKERN_PROM_FLOWS_SAMPLE_RATE'
  ].map((key) => [key, process.env[key]]));
  process.env.REDKERN_PROM_FLOWS_ENABLED = scenario.flowMode && scenario.flowMode !== 'disabled' ? 'true' : 'false';
  process.env.REDKERN_PROM_FLOWS_LEVEL = scenario.flowMode === 'node' ? 'node' : 'flow';
  process.env.REDKERN_PROM_FLOWS_NODE_TYPES = 'bench-pass';
  process.env.REDKERN_PROM_FLOWS_SAMPLE_RATE = '0.01';
  let runtimeNodes = [];
  try {
    await helper.load([passNode, registerPromNodes], [tab, ...scenario.nodes, sink]);
    // The test helper wraps Node.prototype methods in sinon spies that record every call; remove them, or the
    // benchmark measures the spies and keeps every message in memory. It also installs Proxy wrappers outside
    // the sandbox, so restore the original descriptors explicitly.
    runtimeNodes = [...scenario.nodes.map(({ id }) => helper.getNode(id)), helper.getNode('sink')].filter(Boolean);
    restoreNodeInstrumentation(runtimeNodes);
    const node = helper.getNode(scenario.source || 'n1');
    node.context().flow.set('depth', 42);
    const sinkNode = helper.getNode('sink');
    const kinds = ['order', 'refund', 'cancel', 'tip'];
    const messages = scenario.heapStress ? HEAP_MESSAGES : scenario.flowMode ? FLOW_MESSAGES : MESSAGES;
    const rounds = scenario.heapStress ? 1 : scenario.flowMode ? (roundCount ?? FLOW_ROUNDS) : ROUNDS;
    const results = [];
    const heapSamples = [];
    let received = 0;
    let batchTarget = 0;
    let batchDone;
    let measuredMessages = 0;
    const listener = () => {
      received += 1;
      if (received >= batchTarget && batchDone) {
        const resolve = batchDone;
        batchDone = undefined;
        resolve();
      }
    };
    sinkNode.on('input', listener);
    async function sendMessages(count, measure = false) {
      received = 0;
      const started = performance.now();
      for (let i = 0; i < count; i += BATCH) {
        batchTarget = Math.min(count, i + BATCH);
        const batch = new Promise((resolve) => { batchDone = resolve; });
        for (let j = i; j < batchTarget; j += 1) node.receive({ payload: j, kind: kinds[j & 3] });
        await batch;
        if (scenario.heapStress && measure) {
          measuredMessages += batchTarget - i;
          if (measuredMessages % HEAP_SAMPLE_INTERVAL === 0 || measuredMessages === count) {
            global.gc();
            heapSamples.push({
              messages: measuredMessages,
              heapUsedBytes: process.memoryUsage().heapUsed
            });
          }
        }
      }
      const elapsed = performance.now() - started;
      if (measure) results.push(elapsed);
    }
    const warmupMessages = scenario.heapStress
      ? Math.min(messages, 100000)
      : Math.min(messages, Math.max(BATCH, Math.floor(messages / 10)));
    await sendMessages(warmupMessages);
    if (scenario.heapStress) {
      global.gc();
      heapSamples.push({ messages: 0, heapUsedBytes: process.memoryUsage().heapUsed });
    }
    for (let round = 0; round < rounds; round += 1) await sendMessages(messages, true);
    sinkNode.removeListener('input', listener);
    results.sort((a, b) => a - b);
    const median = results[Math.floor(results.length / 2)];
    return {
      name: scenario.name,
      msgPerSec: Math.round(messages / (median / 1000)),
      usPerMsg: (median * 1000) / messages,
      flowMode: scenario.flowMode,
      heapSamples
    };
  } finally {
    await helper.unload();
    restoreNodeInstrumentation(runtimeNodes);
    if (registeredRED) {
      require('../lib/palette.js').getPalette(registeredRED).flowMetrics.stop();
      if (scenario.flowMode === 'noop') registeredRED.hooks.remove('*.bench-noop');
    }
    registeredRED = undefined;
    activeScenario = undefined;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function renderBench() {
  const { getPalette } = require('../lib/palette.js');
  const { EventEmitter } = require('node:events');
  const { normalizeDefinition } = require('../lib/registry.js');
  const RED = { settings: {}, events: new EventEmitter(), log: { warn() {}, error() {}, info() {}, debug() {}, trace() {} } };
  const palette = getPalette(RED);
  const metricsCount = 50;
  const perMetric = Math.ceil(SERIES / metricsCount);
  for (let m = 0; m < metricsCount; m += 1) {
    const type = m % 3 === 0 ? 'histogram' : 'counter';
    const definition = normalizeDefinition({ type, name: `bench_m${m}${type === 'counter' ? '_total' : '_seconds'}`, labelNames: ['step', 'kind'], maxSeries: perMetric }).value;
    const { handle } = palette.metrics.ensure(`owner${m}`, definition);
    for (let s = 0; s < perMetric; s += 1) handle.write(type === 'counter' ? 'inc' : 'observe', { step: `s${s % 50}`, kind: `k${Math.floor(s / 50)}` }, 0.1);
  }
  palette.claimExporter('bench', { defaultMetrics: true, prefix: 'nodered_', hostLabel: false, includeGlobalRegistry: false });
  const sourceText = Array.from({ length: 200 }, (_, i) => `# HELP src_metric_${i} x\n# TYPE src_metric_${i} gauge\nsrc_metric_${i}{instance="a"} ${i}\n`).join('');
  for (let i = 0; i < SOURCES; i += 1) {
    RED.events.emit('redkern:metrics:register', {
      version: 1,
      sourceId: `src${i}`,
      domain: `source${i}`,
      contentType: 'text/plain; version=0.0.4; charset=utf-8',
      metrics: () => sourceText.replaceAll('src_metric_', `src${i}_metric_`)
    });
  }
  await palette.render();
  const times = [];
  let bytes = 0;
  for (let i = 0; i < 20; i += 1) {
    const started = performance.now();
    const text = await palette.render();
    times.push(performance.now() - started);
    bytes = Buffer.byteLength(text);
  }
  times.sort((a, b) => a - b);
  return { series: metricsCount * perMetric, sources: SOURCES, bytes, p50: times[10], p95: times[18] };
}

(async () => {
  await new Promise((resolve) => helper.startServer(resolve));
  if (process.argv.includes('--heap')) {
    if (typeof global.gc !== 'function') throw new Error('Heap stress requires --expose-gc');
    if (!Number.isSafeInteger(HEAP_MESSAGES) || HEAP_MESSAGES < 3 * HEAP_SAMPLE_INTERVAL ||
        !Number.isSafeInteger(HEAP_SAMPLE_INTERVAL) || HEAP_SAMPLE_INTERVAL < BATCH ||
        HEAP_SAMPLE_INTERVAL % BATCH !== 0 || !Number.isFinite(HEAP_MAX_GROWTH_BYTES) ||
        HEAP_MAX_GROWTH_BYTES <= 0) {
      throw new Error('Invalid heap stress limits; use at least three sample intervals and a positive heap-growth limit');
    }
    const result = await runScenario(HEAP_SCENARIO);
    const baseline = result.heapSamples[0].heapUsedBytes;
    const peakGrowth = Math.max(...result.heapSamples.map((sample) => sample.heapUsedBytes - baseline));
    const finalGrowth = result.heapSamples.at(-1).heapUsedBytes - baseline;
    console.log(`Node ${process.version}, Node-RED ${require('node-red/package.json').version}`);
    for (const sample of result.heapSamples) {
      console.log(`${sample.messages.toLocaleString()} messages: ${(sample.heapUsedBytes / 1024 / 1024).toFixed(1)} MiB heap after GC`);
    }
    console.log(`Peak retained heap growth: ${(peakGrowth / 1024 / 1024).toFixed(1)} MiB; ` +
      `final growth: ${(finalGrowth / 1024 / 1024).toFixed(1)} MiB; ` +
      `limit: ${(HEAP_MAX_GROWTH_BYTES / 1024 / 1024).toFixed(1)} MiB`);
    await new Promise((resolve) => helper.stopServer(resolve));
    if (result.heapSamples.length < 4 || peakGrowth > HEAP_MAX_GROWTH_BYTES) {
      throw new Error(`Heap growth exceeded the limit or too few checkpoints were collected: ${peakGrowth} bytes`);
    }
    return;
  }
  const rowsByName = new Map();
  for (const scenario of scenarios.filter((item) => !item.flowMode)) {
    rowsByName.set(scenario.name, await runScenario(scenario));
  }
  const flowScenarios = scenarios.filter((item) => item.flowMode);
  const flowSamples = new Map(flowScenarios.map((scenario) => [scenario.name, []]));
  for (let round = 0; round < FLOW_ROUNDS; round += 1) {
    for (let offset = 0; offset < flowScenarios.length; offset += 1) {
      const scenario = flowScenarios[(offset + round) % flowScenarios.length];
      const result = await runScenario(scenario, 1);
      flowSamples.get(scenario.name).push(result.usPerMsg);
    }
  }
  for (const scenario of flowScenarios) {
    const samples = flowSamples.get(scenario.name).sort((a, b) => a - b);
    const medianUsPerMsg = samples[Math.floor(samples.length / 2)];
    rowsByName.set(scenario.name, {
      name: scenario.name,
      msgPerSec: Math.round(1000000 / medianUsPerMsg),
      usPerMsg: medianUsPerMsg,
      flowMode: scenario.flowMode
    });
  }
  const rows = scenarios.map((scenario) => rowsByName.get(scenario.name));
  const baseline = rows[0].usPerMsg;
  console.log(`Node ${process.version}, Node-RED ${require('node-red/package.json').version}, ` +
    `${MESSAGES} messages x ${ROUNDS} and ${FLOW_MESSAGES} flow messages x ${FLOW_ROUNDS} rounds (median)\n`);
  console.log('| scenario | msg/s | us/msg | overhead us/msg |');
  console.log('| --- | ---: | ---: | ---: |');
  for (const row of rows) {
    row.overhead = row.usPerMsg - baseline;
    console.log(`| ${row.name} | ${row.msgPerSec} | ${row.usPerMsg.toFixed(2)} | ${row === rows[0] ? '-' : row.overhead.toFixed(2)} |`);
  }
  const flowBaseline = rows.find((row) => row.flowMode === 'noop');
  const disabledBaseline = rows.find((row) => row.flowMode === 'disabled');
  const flowRows = rows.filter((row) => row.flowMode === 'flow' || row.flowMode === 'node');
  console.log(`No-op hook dispatcher overhead: ${(((flowBaseline.usPerMsg / disabledBaseline.usPerMsg) - 1) * 100).toFixed(1)}% versus no hooks`);
  for (const row of flowRows) {
    row.overheadPercent = ((row.usPerMsg / flowBaseline.usPerMsg) - 1) * 100;
    console.log(`${row.name}: ${row.overheadPercent.toFixed(1)}% overhead versus no-op hooks`);
  }
  const render = await renderBench();
  console.log(`\n/metrics render: ${render.series} user series + default metrics + ${render.sources} sources x 200 families, ` +
    `${(render.bytes / 1024).toFixed(0)} KiB, p50 ${render.p50.toFixed(1)} ms, p95 ${render.p95.toFixed(1)} ms`);
  await new Promise((resolve) => helper.stopServer(resolve));

  const maxOverhead = Number(process.env.BENCH_MAX_OVERHEAD_US || Infinity);
  const maxRender = Number(process.env.BENCH_MAX_RENDER_MS || Infinity);
  const maxFlowOverhead = Number(process.env.BENCH_MAX_FLOW_OVERHEAD_PERCENT || 5);
  const maxNodeOverhead = Number(process.env.BENCH_MAX_NODE_OVERHEAD_PERCENT || 10);
  const normalRows = rows.filter((row) => !row.flowMode);
  const worst = Math.max(...normalRows.slice(1).map((row) => row.overhead));
  const flowFailure = flowRows.some((row) => row.overheadPercent > (row.flowMode === 'node' ? maxNodeOverhead : maxFlowOverhead));
  if (worst > maxOverhead || render.p95 > maxRender || flowFailure) {
    console.error(`Benchmark gate failed: overhead ${worst.toFixed(2)} us (max ${maxOverhead}), flow hook budget ${maxFlowOverhead}%, node hook budget ${maxNodeOverhead}%, render p95 ${render.p95.toFixed(1)} ms (max ${maxRender})`);
    process.exitCode = 1;
  }
  process.exit();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
