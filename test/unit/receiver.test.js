'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createReceiver, splitFamilies, isPrometheusText004, REGISTER, UNREGISTER, DISCOVER } = require('../../lib/receiver.js');

const CT = 'text/plain; version=0.0.4; charset=utf-8';

function setup() {
  const events = new EventEmitter();
  const warnings = [];
  const receiver = createReceiver({
    RED: { events },
    warn: (key, message) => warnings.push({ key, message }),
    warnOnce: (key, message) => { if (!warnings.some((w) => w.key === key)) warnings.push({ key, message }); }
  });
  return { events, receiver, warnings };
}

function source(id, domain, text, extra = {}) {
  return { version: 1, sourceId: id, domain, contentType: CT, metrics: () => text, ...extra };
}

test('PRM-REG-6: discover is emitted on start and registered sources are appended', async () => {
  const { events, receiver } = setup();
  let discovered = 0;
  events.on(DISCOVER, () => { discovered += 1; });
  receiver.start();
  receiver.start();
  assert.equal(discovered, 1);
  events.emit(REGISTER, source('g1', 'gateway', '# HELP redkern_gateway_up up\n# TYPE redkern_gateway_up gauge\nredkern_gateway_up 1\n'));
  const text = await receiver.render(['# HELP own_total own\n# TYPE own_total counter\nown_total 3\n']);
  assert.match(text, /^own_total 3$/m);
  assert.match(text, /^redkern_gateway_up 1$/m);
  assert.ok(text.indexOf('own_total') < text.indexOf('redkern_gateway_up'));
  assert.deepEqual(receiver.domains(), ['gateway']);
  events.emit(UNREGISTER, { version: 1, sourceId: 'g1' });
  events.emit(UNREGISTER, null);
  assert.equal(receiver.size, 0);
  receiver.stop();
  receiver.stop();
  events.emit(REGISTER, source('g2', 'gateway', 'x 1\n'));
  assert.equal(receiver.size, 0);
});

test('duplicate metric names: own registry wins, then sources in declaration order', async () => {
  const { events, receiver, warnings } = setup();
  receiver.start();
  events.emit(REGISTER, source('a', 'redis', '# TYPE dup gauge\ndup 1\n# TYPE only_a gauge\nonly_a 1\n'));
  events.emit(REGISTER, source('b', 'kafka', '# TYPE dup gauge\ndup 2\n# TYPE only_b gauge\nonly_b 2\n'));
  events.emit(REGISTER, source('a', 'redis', '# TYPE dup gauge\ndup 1\n# TYPE only_a gauge\nonly_a 1\n'));
  let text = await receiver.render([]);
  assert.match(text, /^dup 1$/m);
  assert.doesNotMatch(text, /^dup 2$/m);
  assert.match(text, /^only_b 2$/m);
  assert.ok(warnings.some((w) => w.key.startsWith('DUPLICATE:')));
  text = await receiver.render(['# TYPE dup gauge\ndup 0\n']);
  assert.match(text, /^dup 0$/m);
  assert.equal((text.match(/^dup /gm) || []).length, 1);
});

test('unknown version, malformed descriptors and OpenMetrics sources are ignored', async () => {
  const { events, receiver, warnings } = setup();
  receiver.start();
  events.emit(REGISTER, source('v2', 'x', 'a 1\n', { version: 2 }));
  events.emit(REGISTER, null);
  events.emit(REGISTER, { version: 1, sourceId: 5, metrics: () => '' });
  events.emit(REGISTER, source('om', 'x', 'a 1\n# EOF\n', { contentType: 'application/openmetrics-text; version=1.0.0' }));
  events.emit(REGISTER, source('bad', 'x', 'a 1\n', { contentType: '%%' }));
  assert.equal(receiver.size, 0);
  assert.ok(warnings.some((w) => w.key === 'SOURCE_VERSION'));
  assert.ok(warnings.some((w) => w.key === 'SOURCE_INVALID'));
  assert.ok(warnings.some((w) => w.key === 'SOURCE_CONTENT_TYPE:om'));
});

test('a failing, slow-rejecting or non-text source does not break the export', async () => {
  const { events, receiver, warnings } = setup();
  receiver.start();
  events.emit(REGISTER, source('t', 'throws', '', { metrics: () => { throw new Error('boom'); } }));
  events.emit(REGISTER, source('n', 'number', '', { metrics: () => 42 }));
  events.emit(REGISTER, source('u', 'undefinedThrow', '', { metrics: () => { throw undefined; } }));
  events.emit(REGISTER, source('ok', 'fine', '# TYPE fine gauge\nfine 1\n'));
  const text = await receiver.render([]);
  assert.match(text, /^fine 1$/m);
  assert.ok(warnings.some((w) => w.key === 'SOURCE_FAILED:t'));
  assert.ok(warnings.some((w) => w.key === 'SOURCE_NOT_TEXT:n'));
  assert.ok(warnings.some((w) => w.key === 'SOURCE_FAILED:u' && w.message.includes('unknown error')));
});

test('splitFamilies groups histogram and summary samples with their family', () => {
  const text = [
    '# HELP h help', '# TYPE h histogram', 'h_bucket{le="1"} 1', 'h_bucket{le="+Inf"} 1', 'h_sum 0.5', 'h_count 1',
    '# TYPE s summary', 's{quantile="0.5"} 1', 's_sum 1', 's_count 1',
    'untyped_metric 4', '# a comment', '', '{bad} 1'
  ].join('\n');
  const families = splitFamilies(text);
  assert.deepEqual(families.map((f) => f.name), ['h', 's', 'untyped_metric']);
  assert.equal(families[0].lines.length, 6);
  assert.equal(families[2].lines.length, 2);
  assert.deepEqual(splitFamilies('# orphan comment\n'), []);
});

test('isPrometheusText004 accepts parameters such as charset', () => {
  assert.ok(isPrometheusText004('text/plain; version=0.0.4'));
  assert.ok(isPrometheusText004('Text/Plain; charset=utf-8; version=0.0.4'));
  assert.equal(isPrometheusText004('text/plain'), false);
  assert.equal(isPrometheusText004(undefined), false);
});

test('own texts: fast path keeps text as is, collisions between own texts fall back to splitting', async () => {
  const { receiver, warnings } = setup();
  const text = await receiver.render([
    '# HELP a x\n# TYPE a gauge\na 1',
    '',
    '# HELP a x\n# TYPE a gauge\na 2\n# HELP b x\n# TYPE b gauge\nb 3\n'
  ]);
  assert.equal(text, '# HELP a x\n# TYPE a gauge\na 1\n# HELP b x\n# TYPE b gauge\nb 3\n');
  assert.ok(warnings.some((w) => w.key === 'DUPLICATE:prometheus palette:a'));
});
