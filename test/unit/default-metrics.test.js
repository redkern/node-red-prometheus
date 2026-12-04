'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const promClient = require('@prometheus-io/client');
const { defaultMetricsRegistry, hostName, clearCache } = require('../../lib/default-metrics.js');

test('PRM-DEF-1..3: prefix, optional host label and deploy counter', async () => {
  clearCache();
  let deploys = 0;
  const plain = defaultMetricsRegistry({ promClient, prefix: 'nodered_', hostLabel: false, deployCount: () => deploys });
  deploys = 3;
  let text = await plain.metrics();
  assert.match(text, /^nodered_process_cpu_user_seconds_total /m);
  assert.match(text, /^nodered_nodejs_eventloop_lag_seconds /m);
  assert.match(text, /^nodered_nodejs_heap_size_used_bytes /m);
  assert.match(text, /^nodered_flows_deploy_total 3$/m);
  assert.doesNotMatch(text, /host="/);

  const legacy = defaultMetricsRegistry({ promClient, prefix: 'nodered_', hostLabel: true, deployCount: () => 1 });
  text = await legacy.metrics();
  assert.match(text, new RegExp(`nodered_process_cpu_user_seconds_total\\{host="${hostName()}"\\}`));
  assert.match(text, new RegExp(`nodered_flows_deploy_total\\{host="${hostName()}"\\} 1`));

  assert.equal(defaultMetricsRegistry({ promClient, prefix: 'nodered_', hostLabel: false, deployCount: () => 0 }), plain);
  text = await plain.metrics();
  assert.match(text, /^nodered_flows_deploy_total 0$/m);
  clearCache();
});

test('hostName falls back to os.hostname without HOSTNAME', () => {
  const saved = process.env.HOSTNAME;
  delete process.env.HOSTNAME;
  try {
    assert.equal(hostName(), require('node:os').hostname());
  } finally {
    if (saved !== undefined) process.env.HOSTNAME = saved;
  }
  process.env.HOSTNAME = 'pod-1';
  try {
    assert.equal(hostName(), 'pod-1');
  } finally {
    if (saved === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = saved;
  }
});
