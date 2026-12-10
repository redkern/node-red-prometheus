'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { internals } = require('../../nodes/prometheus.js');

test('parseLimit accepts positive integers only', () => {
  assert.equal(internals.parseLimit(undefined), undefined);
  assert.equal(internals.parseLimit(''), undefined);
  assert.equal(internals.parseLimit(null), undefined);
  assert.equal(internals.parseLimit('abc'), undefined);
  assert.equal(internals.parseLimit(0), undefined);
  assert.equal(internals.parseLimit('25'), 25);
});

test('endpoint paths must be absolute, literal paths without empty or traversal segments', () => {
  assert.equal(internals.isValidEndpointPath('/metrics'), true);
  assert.equal(internals.isValidEndpointPath('/ops/metrics'), true);
  for (const path of ['metrics', '/', '/ops//metrics', '/../metrics', '/metrics?x=1', '/metrics#x', '/has space']) {
    assert.equal(internals.isValidEndpointPath(path), false, path);
  }
});

test('splitList and parseAllowlist normalize editor values', () => {
  assert.deepEqual(internals.splitList([' a ', '', 'b']), ['a', 'b']);
  assert.deepEqual(internals.splitList(undefined), []);
  assert.deepEqual(internals.parseAllowlist('nope'), {});
  assert.deepEqual(internals.parseAllowlist([null, { label: 1 }, { label: ' ' }, { label: 'k', values: '' }, { label: ' k ', values: 'a, b' }]), { k: ['a', 'b'] });
});

test('toLabelValue keeps scalars and rejects everything else', () => {
  assert.equal(internals.toLabelValue(undefined), undefined);
  assert.equal(internals.toLabelValue(null), undefined);
  assert.equal(internals.toLabelValue('x'), 'x');
  assert.equal(internals.toLabelValue(3), '3');
  assert.equal(internals.toLabelValue(false), 'false');
  assert.equal(internals.toLabelValue(10n), '10');
  assert.equal(internals.toLabelValue({}), undefined);
  assert.equal(internals.toLabelValue(Symbol('s')), undefined);
});

test('timersOf creates msg.redkern.prom.timers only when asked', () => {
  assert.equal(internals.timersOf({}, false), undefined);
  assert.equal(internals.timersOf({ redkern: 'x' }, false), undefined);
  assert.equal(internals.timersOf({ redkern: {} }, false), undefined);
  assert.equal(internals.timersOf({ redkern: { prom: {} } }, false), undefined);
  const msg = { redkern: { other: 1 } };
  const timers = internals.timersOf(msg, true);
  assert.deepEqual(msg.redkern, { other: 1, prom: { timers: {} } });
  assert.equal(internals.timersOf(msg, false), timers);
  const fresh = {};
  internals.timersOf(fresh, true);
  assert.deepEqual(fresh, { redkern: { prom: { timers: {} } } });
});

test('evaluateProperty: sync types, async context types, errors and unknown types', async () => {
  const calls = [];
  const RED = {
    util: {
      evaluateNodeProperty(value, type, _node, _msg, callback) {
        calls.push(type);
        if (!callback) return `${type}:${value}`;
        if (value === 'fail') return callback(new Error('store down'));
        return callback(null, `${type}:${value}`);
      }
    }
  };
  assert.equal(internals.evaluateProperty(RED, {}, 'v', 'msg', {}), 'msg:v');
  assert.equal(internals.evaluateProperty(RED, {}, 'v', 'jsonata', {}), 'str:v');
  assert.equal(await internals.evaluateProperty(RED, {}, 'v', 'flow', {}), 'flow:v');
  await assert.rejects(internals.evaluateProperty(RED, {}, 'fail', 'global', {}), /store down/);
  assert.deepEqual(calls, ['msg', 'str', 'flow', 'global']);
});
