'use strict';

const http = require('node:http');
const kit = require('@redkern/node-red-kit');

// PRM-EXP-1, PRM-EXP-4: dedicated scrape listener.
//
// Deviation from PRM-EXP-1 (recorded in docs/spec.md, section "Deviations"): kit 1.1.0
// createInternalServer accepts only loopback ('local') routes or a token fixed at kit.init time.
// Prometheus scrapes the pod IP, and PRM-EXP-4 also needs an explicit allowUnauthenticated mode and a
// token from exporter credentials, so this palette owns a minimal listener built on the kit auth
// primitives (extractToken, secureCompare) with the same limits as the kit listener.

const REQUEST_LIMIT = 16;
const METRICS_PATH = '/metrics';

/**
 * @param {{
 *   host: string,
 *   port: number,
 *   auth: { mode: 'token', token: string } | { mode: 'none' },
 *   render: (signal: AbortSignal) => Promise<{ status: number, body: string, contentType: string }>,
 *   log: { error: (message: unknown, meta?: object) => void },
 *   handlerTimeoutMs?: number
 * }} options
 */
function createListener({ host, port, auth, render, log, handlerTimeoutMs = 10000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('port must be between 1 and 65535');
  if (!auth || (auth.mode !== 'none' && (auth.mode !== 'token' || typeof auth.token !== 'string' || auth.token.length === 0))) {
    throw new TypeError('listener auth must be { mode: "none" } or { mode: "token", token }');
  }
  let server;
  let active = 0;

  async function dispatch(request, response) {
    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname !== METRICS_PATH) return writeText(response, 404, 'Not found\n');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.setHeader('allow', 'GET, HEAD');
      return writeText(response, 405, 'Method not allowed\n');
    }
    if (auth.mode === 'token' && !kit.secureCompare(auth.token, kit.extractToken(request))) {
      response.setHeader('www-authenticate', 'Bearer');
      return writeText(response, 401, 'Unauthorized\n');
    }
    if (active >= REQUEST_LIMIT) return writeText(response, 503, 'Server busy\n');
    active += 1;
    const controller = new AbortController();
    const onClose = () => controller.abort();
    response.once('close', onClose);
    try {
      const result = await kit.withTimeout(render(controller.signal), handlerTimeoutMs, { code: 'SCRAPE_TIMEOUT' });
      if (response.headersSent || response.destroyed) return;
      response.writeHead(result.status, {
        'content-type': result.contentType,
        'content-length': Buffer.byteLength(result.body),
        'cache-control': 'no-store'
      });
      response.end(request.method === 'HEAD' ? undefined : result.body);
    } catch (error) {
      log.error(error, { key: error?.code || 'SCRAPE_FAILED' });
      if (!response.headersSent && !response.destroyed) writeText(response, error?.code === 'SCRAPE_TIMEOUT' ? 504 : 500, 'Could not export metrics\n');
    } finally {
      controller.abort();
      response.removeListener('close', onClose);
      active -= 1;
    }
  }

  function handle(request, response) {
    return dispatch(request, response).catch((error) => {
      log.error(error, { key: 'SCRAPE_DISPATCH_FAILED' });
      if (!response.headersSent) writeText(response, 500, 'Internal error\n');
    });
  }

  return {
    host,
    port,
    /** Request handler with the listener's auth and limits; used by the listener and by tests. */
    handle,
    /** Opens the port. Rejects with the socket error (for example EADDRINUSE) so the caller can retry. */
    listen() {
      if (server) return Promise.resolve();
      const instance = http.createServer({ maxHeaderSize: 16 * 1024 }, handle);
      instance.headersTimeout = 10000;
      instance.requestTimeout = 30000;
      instance.keepAliveTimeout = 65000;
      instance.maxHeadersCount = 100;
      return new Promise((resolve, reject) => {
        const failed = (error) => {
          instance.removeListener('listening', listening);
          reject(error);
        };
        const listening = () => {
          instance.removeListener('error', failed);
          instance.on('error', (error) => log.error(error, { key: error?.code || 'LISTENER_ERROR' }));
          server = instance;
          resolve();
        };
        instance.once('error', failed);
        instance.once('listening', listening);
        instance.listen({ host, port, exclusive: true });
      });
    },
    async close(timeoutMs = 5000) {
      const instance = server;
      server = undefined;
      if (!instance) return;
      const closing = new Promise((resolve) => instance.close(() => resolve()));
      instance.closeIdleConnections?.();
      try {
        await kit.withTimeout(closing, timeoutMs, { code: 'LISTENER_CLOSE_TIMEOUT' });
      } catch {
        instance.closeAllConnections?.();
        await closing;
      }
    },
    get listening() { return Boolean(server?.listening); },
    address() { return server?.address(); }
  };
}

function writeText(response, status, body) {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

module.exports = { createListener, METRICS_PATH };
