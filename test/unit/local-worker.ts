import type { TestContext } from 'node:test';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import { createStorage } from './helpers.js';

export const localOwner = {
  AUTH_MODE: 'local-dev',
  OWNER_EMAIL: 'owner@example.com',
  ADMIN_ORIGIN: 'http://admin.localhost:8787',
  VIEWER_ORIGIN: 'http://viewer.localhost:8788',
  LOCAL_DEV_OWNER_TOKEN: 'local-dev-owner-session-token',
} as const;

export function createLocalWorker(t: TestContext, token: string = localOwner.LOCAL_DEV_OWNER_TOKEN) {
  const { db, r2, d1, bucket } = createStorage(t);
  const env: BaseWorkerEnv = { ...localOwner, LOCAL_DEV_OWNER_TOKEN: token, DB: d1, DOCUMENTS_BUCKET: bucket };
  return { db, r2, env };
}
