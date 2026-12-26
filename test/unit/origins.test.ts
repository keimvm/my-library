import assert from 'node:assert/strict';
import test from 'node:test';
import { workerOrigins } from '../e2e/origins.js';

test('the README login helper uses the dev server ports outside Playwright', () => {
  assert.deepEqual(workerOrigins({}), {
    ADMIN_ORIGIN: 'http://admin.localhost:8787',
    VIEWER_ORIGIN: 'http://viewer.localhost:8788',
    MCP_ORIGIN: 'http://127.0.0.1:8789',
  });
});

test('Playwright can still assign each local worker its own port', () => {
  assert.deepEqual(workerOrigins({ E2E_ADMIN_PORT: '11001', E2E_VIEWER_PORT: '11002', E2E_MCP_PORT: '11003' }), {
    ADMIN_ORIGIN: 'http://admin.localhost:11001',
    VIEWER_ORIGIN: 'http://viewer.localhost:11002',
    MCP_ORIGIN: 'http://127.0.0.1:11003',
  });
});
