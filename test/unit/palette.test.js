'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getPalette, hasBearerToken } = require('../../lib/palette.js');

function fakeRED() {
  const warnings = [];
  return {
    warnings,
    settings: {},
    events: new EventEmitter(),
    log: { warn: (line) => warnings.push(line), error() {}, info() {}, debug() {}, trace() {} }
  };
}

test('getPalette returns one context per runtime', () => {
  const RED = fakeRED();
  const palette = getPalette(RED);
  assert.equal(getPalette(RED), palette);
  assert.notEqual(getPalette(fakeRED()), palette);
  assert.equal(palette.tokenConfigured, false);
});

test('editor comms event listeners are shared by runtimes using the same event emitter', () => {
  const events = new EventEmitter();
  const first = fakeRED();
  const second = fakeRED();
  first.events = events;
  second.events = events;
  getPalette(first);
  getPalette(second);
  assert.equal(events.listenerCount('comms:connection-added'), 1);
  assert.equal(events.listenerCount('comms:connection-removed'), 1);
});

test('claimExporter allows one exporter and re-claims by the same id', () => {
  const palette = getPalette(fakeRED());
  assert.equal(palette.claimExporter('a', {}), true);
  assert.equal(palette.claimExporter('a', {}), true);
  assert.equal(palette.claimExporter('b', {}), false);
  palette.releaseExporter('b');
  assert.equal(palette.claimExporter('b', {}), false);
  palette.releaseExporter('a');
  assert.equal(palette.claimExporter('b', {}), true);
});

test('palette warnOnce is bounded', () => {
  const RED = fakeRED();
  const palette = getPalette(RED);
  for (let i = 0; i < 1030; i += 1) palette.warnOnce(`k${i}`, `w${i}`);
  palette.warnOnce('k0', 'again');
  assert.equal(RED.warnings.filter((line) => line.includes('again')).length, 1);
});

test('without an exporter /metrics contains the palette registry and flow starts sweep orphans', async () => {
  const RED = fakeRED();
  const palette = getPalette(RED);
  const release = palette.acquire();
  try {
    assert.match(await palette.render(), /redkern_prom_dropped_series_total/);
    RED.events.emit('flows:started');
  } finally {
    release();
  }
});

test('runtime listeners are released after the last palette node closes', () => {
  const RED = fakeRED();
  const palette = getPalette(RED);
  const releaseA = palette.acquire();
  const releaseB = palette.acquire();
  for (const event of ['flows:started', 'redkern:metrics:register', 'redkern:metrics:unregister']) {
    assert.equal(RED.events.listenerCount(event), 1);
  }

  releaseA();
  assert.equal(RED.events.listenerCount('flows:started'), 1);
  releaseB();
  releaseB();
  for (const event of ['flows:started', 'redkern:metrics:register', 'redkern:metrics:unregister']) {
    assert.equal(RED.events.listenerCount(event), 0);
  }
  assert.equal(RED.events.listenerCount('comms:connection-added'), 1);
  assert.equal(RED.events.listenerCount('comms:connection-removed'), 1);
});

test('editor comms connections are counted without exposing client sessions', async () => {
  const RED = fakeRED();
  const palette = getPalette(RED);
  palette.claimExporter('exporter', {
    defaultMetrics: true,
    prefix: 'nodered_',
    hostLabel: false,
    includeGlobalRegistry: false
  });
  const release = palette.acquire();
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  try {
    RED.events.emit('comms:connection-added', { session: 'private-session-1' });
    RED.events.emit('comms:connection-added', { session: 'private-session-2' });
    now += 2500;
    let text = await palette.render();
    assert.match(text, /^nodered_editor_comms_clients 2$/m);
    assert.match(text, /^nodered_editor_comms_client_age_seconds 2\.5$/m);
    assert.doesNotMatch(text, /private-session/);

    RED.events.emit('comms:connection-removed', { session: 'private-session-1' });
    RED.events.emit('comms:connection-removed', { session: 'private-session-2' });
    RED.events.emit('comms:connection-removed', { session: 'private-session-2' });
    text = await palette.render();
    assert.match(text, /^nodered_editor_comms_clients 0$/m);
    assert.match(text, /^nodered_editor_comms_client_age_seconds 0$/m);
  } finally {
    Date.now = originalNow;
    release();
  }
});

test('the metrics token can be read from settings.js', () => {
  const RED = fakeRED();
  RED.settings.redkernPromExporterMetricsToken = 'x'.repeat(40);
  assert.equal(getPalette(RED).tokenConfigured, true);
  const blank = fakeRED();
  blank.settings.redkernPromExporterMetricsToken = '  ';
  assert.equal(getPalette(blank).tokenConfigured, false);
});

test('bearer authorization requires an exact token match', () => {
  const token = 'x'.repeat(40);
  assert.equal(hasBearerToken(`Bearer ${token}`, token), true);
  assert.equal(hasBearerToken(`Bearer ${'y'.repeat(40)}`, token), false);
  assert.equal(hasBearerToken(`Basic ${token}`, token), false);
  assert.equal(hasBearerToken(undefined, token), false);
  assert.equal(hasBearerToken(`Bearer ${token}`, undefined), false);
});

test('httpNode middleware logs render errors and only sends 500 before headers are sent', async () => {
  const RED = fakeRED();
  let middleware;
  RED.httpNode = { use(handler) { middleware = handler; } };
  const palette = getPalette(RED);
  assert.equal(palette.installHttpNodeEndpoint(), true);
  assert.equal(palette.installHttpNodeEndpoint(), true);
  assert.equal(palette.claimExporter('e1', {
    mode: 'httpNode',
    path: '/redkernMetrics',
    authType: 'none',
    defaultMetrics: false,
    includeGlobalRegistry: false
  }), true);
  palette.metrics.metrics = () => Promise.reject(new Error('registry unavailable'));

  const response = {
    headersSent: false,
    statusCode: undefined,
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    send() {},
    end() {}
  };
  middleware({ path: '/redkernMetrics', headers: {} }, response, () => assert.fail('unexpected next'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(response.statusCode, 500);

  const headersAlreadySent = { ...response, headersSent: true, statusCode: undefined };
  middleware({ path: '/redkernMetrics', headers: {} }, headersAlreadySent, () => assert.fail('unexpected next'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(headersAlreadySent.statusCode, undefined);
});
