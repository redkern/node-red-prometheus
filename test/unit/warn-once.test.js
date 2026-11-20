'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWarnOnce, describeError } = require('../../lib/warn-once.js');

test('createWarnOnce logs a key once and clears its memory at the limit', () => {
  const logged = [];
  const warnOnce = createWarnOnce((message, meta) => logged.push(meta.key), 2);
  assert.equal(warnOnce('a', 'A'), true);
  assert.equal(warnOnce('a', 'A'), false);
  assert.equal(warnOnce('b', 'B'), true);
  assert.equal(warnOnce('c', 'C'), true);
  assert.equal(warnOnce('a', 'A'), true);
  assert.deepEqual(logged, ['a', 'b', 'c', 'a']);
});

test('describeError handles errors and thrown non-errors', () => {
  assert.equal(describeError(new Error('boom')), 'boom');
  assert.equal(describeError('text'), 'text');
  assert.equal(describeError(undefined), 'undefined');
});
