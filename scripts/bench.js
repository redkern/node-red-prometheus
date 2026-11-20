'use strict';

// Benchmark for the two hot paths of the palette:
//   1. per-message cost of redkern-prom-metric inside a real Node-RED runtime, against a bare pass-through node;
//   2. render time of /metrics for a realistic registry plus other redkern palettes as sources.
//
// Usage: npm run bench            (BENCH_MESSAGES, BENCH_SERIES, BENCH_SOURCES tune the size)
// Optional gates for CI: BENCH_MAX_OVERHEAD_US (per message), BENCH_MAX_RENDER_MS (one scrape).

const { performance } = require('node:perf_hooks');
const helper = require('node-red-node-test-helper');
const promNodes = require('../nodes/prometheus.js');

const MESSAGES = Number(process.env.BENCH_MESSAGES || 50000);
const BATCH = 500;
const SERIES = Number(process.env.BENCH_SERIES || 10000);
const SOURCES = Number(process.env.BENCH_SOURCES || 3);
const ROUNDS = Number(process.env.BENCH_ROUNDS || 5);

helper.init(require.resolve('node-red'));

function passNode(RED) {
  RED.nodes.registerType('bench-pass', function (config) {
    RED.nodes.createNode(this, config);
    this.on('input', (msg, send, done) => { send(msg); done(); });
  });
}

const tab = { id: 'f1', type: 'tab', label: 'bench' };
const sink = { id: 'sink', type: 'helper', z: 'f1' };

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
  }
];

async function runScenario(scenario) {
  await helper.load([passNode, promNodes], [tab, ...scenario.nodes, sink]);
  // The test helper wraps Node.prototype methods in sinon spies that record every call; remove them, or the
  // benchmark measures the spies and keeps every message in memory.
  helper._sandbox.restore();
  const node = helper.getNode('n1');
  node.context().flow.set('depth', 42);
  const sinkNode = helper.getNode('sink');
  const kinds = ['order', 'refund', 'cancel', 'tip'];
  const results = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    // One listener only: Node-RED iterates input handlers in place, so removing one during delivery skips the next.
    let received = 0;
    let batchTarget = 0;
    let batchDone;
    const listener = () => {
      received += 1;
      if (received >= batchTarget && batchDone) {
        const resolve = batchDone;
        batchDone = undefined;
        resolve();
      }
    };
    sinkNode.on('input', listener);
    const started = performance.now();
    // Messages are injected in bounded batches so the runtime queue stays small, like a consumer with backpressure.
    for (let i = 0; i < MESSAGES; i += BATCH) {
      batchTarget = Math.min(MESSAGES, i + BATCH);
      const batch = new Promise((resolve) => { batchDone = resolve; });
      for (let j = i; j < batchTarget; j += 1) node.receive({ payload: j, kind: kinds[j & 3], ms: j % 900 });
      await batch;
    }
    results.push(performance.now() - started);
    sinkNode.removeListener('input', listener);
  }
  await helper.unload();
  results.sort((a, b) => a - b);
  const median = results[Math.floor(ROUNDS / 2)];
  return { name: scenario.name, msgPerSec: Math.round(MESSAGES / (median / 1000)), usPerMsg: (median * 1000) / MESSAGES };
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
  const rows = [];
  for (const scenario of scenarios) rows.push(await runScenario(scenario));
  const baseline = rows[0].usPerMsg;
  console.log(`Node ${process.version}, Node-RED ${require('node-red/package.json').version}, ${MESSAGES} messages x ${ROUNDS} rounds (median)\n`);
  console.log('| scenario | msg/s | us/msg | overhead us/msg |');
  console.log('| --- | ---: | ---: | ---: |');
  for (const row of rows) {
    row.overhead = row.usPerMsg - baseline;
    console.log(`| ${row.name} | ${row.msgPerSec} | ${row.usPerMsg.toFixed(2)} | ${row === rows[0] ? '-' : row.overhead.toFixed(2)} |`);
  }
  const render = await renderBench();
  console.log(`\n/metrics render: ${render.series} user series + default metrics + ${render.sources} sources x 200 families, ` +
    `${(render.bytes / 1024).toFixed(0)} KiB, p50 ${render.p50.toFixed(1)} ms, p95 ${render.p95.toFixed(1)} ms`);
  await new Promise((resolve) => helper.stopServer(resolve));

  const maxOverhead = Number(process.env.BENCH_MAX_OVERHEAD_US || Infinity);
  const maxRender = Number(process.env.BENCH_MAX_RENDER_MS || Infinity);
  const worst = Math.max(...rows.slice(1).map((row) => row.overhead));
  if (worst > maxOverhead || render.p95 > maxRender) {
    console.error(`Benchmark gate failed: overhead ${worst.toFixed(2)} us (max ${maxOverhead}), render p95 ${render.p95.toFixed(1)} ms (max ${maxRender})`);
    process.exitCode = 1;
  }
  process.exit();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
