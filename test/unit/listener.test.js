'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createListener } = require('../../lib/listener.js');

const log = { errors: [], error(message, meta) { this.errors.push({ message, meta }); } };

async function start(options) {
  const listener = createListener({ host: '127.0.0.1', port: options.port, log, render: async () => ({ status: 200, body: 'm 1\n', contentType: 'text/plain; version=0.0.4; charset=utf-8' }), ...options });
  await listener.listen();
  return listener;
}

test('PRM-EXP-4: token mode requires a matching bearer token', async () => {
  const token = 'a'.repeat(40);
  const listener = await start({ port: 19601, auth: { mode: 'token', token } });
  try {
    const url = 'http://127.0.0.1:19601/metrics';
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const ok = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    assert.equal(await ok.text(), 'm 1\n');
    assert.equal((await fetch(url, { headers: { 'x-api-key': token } })).status, 200);
    assert.ok(listener.listening);
    assert.equal(listener.address().port, 19601);
  } finally {
    await listener.close();
    await listener.close();
  }
  assert.equal(listener.listening, false);
});

test('allowUnauthenticated mode, 404, 405 and HEAD', async () => {
  const listener = await start({ port: 19602, auth: { mode: 'none' } });
  try {
    assert.equal((await fetch('http://127.0.0.1:19602/metrics')).status, 200);
    assert.equal((await fetch('http://127.0.0.1:19602/other')).status, 404);
    const post = await fetch('http://127.0.0.1:19602/metrics', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    const head = await fetch('http://127.0.0.1:19602/metrics', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '4');
    await listener.listen();
  } finally {
    await listener.close();
  }
});

test('render failures and timeouts answer 500/504 without crashing', async () => {
  const failing = await start({ port: 19603, auth: { mode: 'none' }, render: async () => { throw new Error('x'); } });
  const slow = await start({ port: 19604, auth: { mode: 'none' }, handlerTimeoutMs: 20, render: () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: '', contentType: 'text/plain' }), 200)) });
  try {
    assert.equal((await fetch('http://127.0.0.1:19603/metrics')).status, 500);
    assert.equal((await fetch('http://127.0.0.1:19604/metrics')).status, 504);
  } finally {
    await failing.close();
    await slow.close();
  }
});

test('a busy port rejects listen with EADDRINUSE', async () => {
  const first = await start({ port: 19605, auth: { mode: 'none' } });
  const second = createListener({ host: '127.0.0.1', port: 19605, auth: { mode: 'none' }, log, render: async () => ({}) });
  try {
    await assert.rejects(second.listen(), { code: 'EADDRINUSE' });
  } finally {
    await first.close();
  }
});

test('invalid options throw', () => {
  const render = async () => ({});
  assert.throws(() => createListener({ host: '0.0.0.0', port: 0, auth: { mode: 'none' }, log, render }), /port/);
  assert.throws(() => createListener({ host: '0.0.0.0', port: 1, auth: { mode: 'token', token: '' }, log, render }), /auth/);
  assert.throws(() => createListener({ host: '0.0.0.0', port: 1, auth: undefined, log, render }), /auth/);
});

test('handle() turns an unexpected dispatch failure into a logged 500', async () => {
  const errors = [];
  const listener = createListener({ host: '127.0.0.1', port: 1, auth: { mode: 'none' }, log: { error: (message, meta) => errors.push(meta.key) }, render: async () => ({}) });
  const written = [];
  const response = {
    headersSent: false,
    writeHead(status) { written.push(status); },
    end() {}
  };
  await listener.handle({ url: 'http://[broken', method: 'GET', headers: {} }, response);
  assert.deepEqual(written, [500]);
  assert.deepEqual(errors, ['SCRAPE_DISPATCH_FAILED']);
  const sent = { headersSent: true, writeHead() { throw new Error('must not write'); }, end() {} };
  await listener.handle({ url: 'http://[broken', method: 'GET', headers: {} }, sent);
});

test('close() force-closes connections that outlive its timeout', async () => {
  let release;
  const listener = await start({
    port: 19606,
    auth: { mode: 'none' },
    render: () => new Promise((resolve) => { release = () => resolve({ status: 200, body: '', contentType: 'text/plain' }); })
  });
  const pending = fetch('http://127.0.0.1:19606/metrics').catch((error) => error);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 10));
  await listener.close(20);
  assert.equal(listener.listening, false);
  release();
  assert.ok(await pending);
});
