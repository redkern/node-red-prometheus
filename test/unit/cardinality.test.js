'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCardinalityGuard, OTHER } = require('../../lib/cardinality.js');

test('PRM-CARD-1/2: keeps existing series and drops new ones above the limit', () => {
  let drops = 0;
  const guard = createCardinalityGuard({ labelNames: ['a'], maxSeries: 2, onDrop: () => { drops += 1; } });
  assert.deepEqual(guard.admit({ a: '1' }), { a: '1' });
  assert.deepEqual(guard.admit({ a: '2' }), { a: '2' });
  assert.equal(guard.admit({ a: '3' }), null);
  assert.deepEqual(guard.admit({ a: '1' }), { a: '1' });
  assert.equal(drops, 1);
  assert.equal(guard.size, 2);
  assert.equal(guard.dropped, 1);
});

test('10 000 unique values produce exactly maxSeries series', () => {
  const guard = createCardinalityGuard({ labelNames: ['id'], maxSeries: 1000 });
  let kept = 0;
  for (let i = 0; i < 10000; i += 1) if (guard.admit({ id: String(i) })) kept += 1;
  assert.equal(kept, 1000);
  assert.equal(guard.dropped, 9000);
});

test('PRM-CARD-4: values outside the allowlist become "other"', () => {
  const guard = createCardinalityGuard({ labelNames: ['country', 'x'], allowlist: { country: ['ua', 'pl'] } });
  assert.deepEqual(guard.admit({ country: 'ua', x: '1' }), { country: 'ua', x: '1' });
  assert.deepEqual(guard.admit({ country: 'de', x: '1' }), { country: OTHER, x: '1' });
  assert.deepEqual(guard.admit({ country: 'fr', x: '1' }), { country: OTHER, x: '1' });
  assert.equal(guard.size, 2);
});

test('update changes limits without forgetting series and ignores invalid limits', () => {
  const guard = createCardinalityGuard({ labelNames: ['a'], maxSeries: 1 });
  guard.admit({ a: '1' });
  assert.equal(guard.admit({ a: '2' }), null);
  guard.update({ maxSeries: 3 });
  assert.ok(guard.admit({ a: '2' }));
  assert.equal(guard.size, 2);
  guard.update({ maxSeries: -5 });
  assert.equal(guard.limit, 1000);
  guard.update();
  assert.equal(guard.limit, 1000);
  guard.update({ allowlist: null });
  assert.deepEqual(guard.admit({ a: '1' }), { a: '1' });
});

test('empty allowlist entries are ignored and label values cannot collide through separators', () => {
  const guard = createCardinalityGuard({ labelNames: ['a', 'b'], allowlist: { a: [] } });
  guard.admit({ a: 'x,y', b: 'z' });
  guard.admit({ a: 'x', b: 'y,z' });
  assert.equal(guard.size, 2);
});
