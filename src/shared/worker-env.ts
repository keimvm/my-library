import type { AuthMode } from './types.js';

export interface BaseWorkerEnv {
  DB: D1Database;
  DOCUMENTS_BUCKET: R2Bucket;
  AUTH_MODE: AuthMode;
  OWNER_EMAIL: string;
  ADMIN_ORIGIN: string;
  SITE_NAVIGATION?: string;
  VIEWER_ORIGIN: string;
  MCP_ORIGIN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  OWNER_ACCESS_AUD?: string;
  MCP_ACCESS_AUD?: string;
  MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID?: string;
  MCP_PORTAL_TOKEN?: string;
  MCP_ALLOW_DIRECT_OWNER_OAUTH?: string;
  LOCAL_DEV_OWNER_TOKEN?: string;
  LOCAL_DEV_MCP_TOKEN?: string;
  MCP_RATE_LIMITER?: RateLimit;
  MCP_WRITE_RATE_LIMITER?: RateLimit;
  MAX_MCP_HTML_BYTES?: string;
  MAX_MCP_GET_DOCUMENT_CHARS?: string;
}
