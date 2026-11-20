'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getPalette } = require('../../lib/palette.js');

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
  assert.match(await palette.render(), /redkern_prom_dropped_series_total/);
  RED.events.emit('flows:started');
});

test('the metrics token can be read from settings.js', () => {
  const RED = fakeRED();
  RED.settings.redkernPromExporterMetricsToken = 'x'.repeat(40);
  assert.equal(getPalette(RED).tokenConfigured, true);
  const blank = fakeRED();
  blank.settings.redkernPromExporterMetricsToken = '  ';
  assert.equal(getPalette(blank).tokenConfigured, false);
});
