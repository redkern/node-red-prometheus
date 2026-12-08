'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const promClient = require('@prometheus-io/client');
const { defaultMetricsRegistry, hostName, clearCache } = require('../../lib/default-metrics.js');

test('PRM-DEF-1..3: prefix, optional host label and deploy counter', async () => {
  clearCache();
  let deploys = 0;
  let clients = 0;
  const plain = defaultMetricsRegistry({
    promClient,
    prefix: 'nodered_',
    hostLabel: false,
    deployCount: () => deploys,
    editorCommsClients: () => clients
  });
  deploys = 3;
  let text = await plain.metrics();
  assert.match(text, /^nodered_process_cpu_user_seconds_total /m);
  assert.match(text, /^nodered_nodejs_eventloop_lag_seconds /m);
  assert.match(text, /^nodered_nodejs_heap_size_used_bytes /m);
  assert.match(text, /^nodered_nodejs_heap_size_limit_bytes [1-9]\d*$/m);
  assert.match(text, /^nodered_editor_comms_clients 0$/m);
  assert.match(text, /^nodered_editor_comms_client_age_seconds 0$/m);
  assert.match(text, /^nodered_flows_deploy_total 3$/m);
  assert.doesNotMatch(text, /host="/);
  clients = 2;
  text = await plain.metrics();
  assert.match(text, /^nodered_editor_comms_clients 2$/m);

  const legacy = defaultMetricsRegistry({ promClient, prefix: 'nodered_', hostLabel: true, deployCount: () => 1 });
  text = await legacy.metrics();
  assert.match(text, new RegExp(`nodered_process_cpu_user_seconds_total\\{host="${hostName()}"\\}`));
  assert.match(text, new RegExp(`nodered_nodejs_heap_size_limit_bytes\\{host="${hostName()}"\\} [1-9]`));
  assert.match(text, new RegExp(`nodered_editor_comms_clients\\{host="${hostName()}"\\} 0`));
  assert.match(text, new RegExp(`nodered_editor_comms_client_age_seconds\\{host="${hostName()}"\\} 0`));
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

test('default metrics update the registered editor comms client callback', async () => {
  clearCache();
  let clients = 1;
  let age = 0;
  const options = { promClient, prefix: 'nodered_', hostLabel: false, deployCount: () => 0 };
  const registry = defaultMetricsRegistry({
    ...options,
    editorCommsClients: () => clients,
    editorCommsClientAge: () => age
  });
  clients = 3;
  age = 86401;
  const sameRegistry = defaultMetricsRegistry({
    ...options,
    editorCommsClients: () => clients,
    editorCommsClientAge: () => age
  });
  assert.equal(sameRegistry, registry);
  const text = await registry.metrics();
  assert.match(text, /^nodered_editor_comms_clients 3$/m);
  assert.match(text, /^nodered_editor_comms_client_age_seconds 86401$/m);
  clearCache();
});
