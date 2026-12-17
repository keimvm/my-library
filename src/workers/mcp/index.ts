import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import { authenticateMcpOwner, isSafeLocalDevMode } from '../../shared/auth.js';
import { DEFAULT_MCP_MAX_HTML_BYTES, MAX_JSON_UPLOAD_BYTES } from '../../shared/document-limits.js';
import {
  baseSecurityHeaders,
  jsonResponse,
  NON_DOCUMENT_CSP,
  readBodyWithLimit,
  withTransportSecurity,
} from '../../shared/security.js';
import type { BaseWorkerEnv } from '../../shared/worker-env.js';
import { createMyLibraryMcpServer } from './server.js';

interface McpRequestAuthExtra {
  env: BaseWorkerEnv;
  ownerEmail: string;
}

const MCP_ROUTE = '/mcp';
const MAX_MCP_REQUEST_BODY_BYTES = MAX_JSON_UPLOAD_BYTES + DEFAULT_MCP_MAX_HTML_BYTES;

const LOCAL_DEV_CORS_OPTIONS = {
  origin: '*',
  headers: 'Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
  methods: 'GET, POST, DELETE, OPTIONS',
  exposeHeaders: 'mcp-session-id',
  maxAge: 86400,
};

const mcpHandlerCache = new Map<string, ReturnType<typeof createMcpHandler>>();

function resolveProductionHostname(env: BaseWorkerEnv, url: URL): string {
  if (env.MCP_ORIGIN) {
    try {
      return new URL(env.MCP_ORIGIN).hostname.toLowerCase();
    } catch {
      // Fall back to request URL hostname if MCP_ORIGIN is malformed.
    }
  }
  return url.hostname.toLowerCase();
}

function getMcpHandler(request: Request, env: BaseWorkerEnv, url: URL): ReturnType<typeof createMcpHandler> {
  const isLocal = isSafeLocalDevMode(request, env);
  const prodHostname = isLocal ? '' : resolveProductionHostname(env, url);
  const cacheKey = isLocal ? 'local' : `prod:${prodHostname}`;
  const cached = mcpHandlerCache.get(cacheKey);
  if (cached) return cached;

  const handler = createMcpHandler(
    (ctx) => {
      const extra = ctx.authInfo?.extra as McpRequestAuthExtra | undefined;
      if (!extra?.env || !extra?.ownerEmail) {
        throw new Error('Missing verified authentication context');
      }
      return createMyLibraryMcpServer(extra.env, extra.ownerEmail);
    },
    {
      route: MCP_ROUTE,
      maxRequestBodySize: MAX_MCP_REQUEST_BODY_BYTES,
      // Production MCP is server-to-server / CLI only: disable wildcard CORS and pin Host & Origin
      // validation explicitly to MCP_ORIGIN (also protects custom domains and blocks localhost Origin).
      ...(isLocal
        ? { corsOptions: LOCAL_DEV_CORS_OPTIONS }
        : {
            corsOptions: false as const,
            allowedHostnames: [prodHostname],
            allowedOriginHostnames: [prodHostname],
          }),
      onerror: (error) => {
        // Never log HTML body, bearer/JWT tokens, or secrets.
        console.error('MCP handler error:', error instanceof Error ? error.message : 'unknown error');
      },
    },
  );
  mcpHandlerCache.set(cacheKey, handler);
  return handler;
}

function attachMcpSecurityHeaders(response: Response, url: URL): Response {
  const headers = new Headers(response.headers);
  baseSecurityHeaders(NON_DOCUMENT_CSP).forEach((value, name) => headers.set(name, value));
  return withTransportSecurity(
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
    url,
  );
}

/** Malformed JSON yields undefined, so the MCP SDK answers it with its own JSON-RPC parse error. */
function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Only full HTML uploads may use the extra transport space. Count the original UTF-8
// text once and keep every other JSON-RPC field in the ordinary request budget.
const htmlUpload = z.looseObject({
  method: z.literal('tools/call'),
  params: z.looseObject({
    name: z.enum(['publish_html', 'update_document']),
    arguments: z.looseObject({ html: z.string() }),
  }),
});

function fitsUploadBudget(body: unknown): boolean {
  const upload = htmlUpload.safeParse(body);
  if (!upload.success) return false;
  const encoder = new TextEncoder();
  const args = upload.data.params.arguments;
  const htmlBytes = encoder.encode(args.html).byteLength;
  args.html = '';
  return htmlBytes + encoder.encode(JSON.stringify(upload.data)).byteLength <= MAX_JSON_UPLOAD_BYTES;
}

interface HandleMcpRequestOptions {
  jwksLoader?: Parameters<typeof authenticateMcpOwner>[2];
}

export async function handleMcpWorkerFetch(
  request: Request,
  env: BaseWorkerEnv,
  _ctx?: ExecutionContext,
  options?: HandleMcpRequestOptions,
): Promise<Response> {
  const url = new URL(request.url);
  const finish = (response: Response) => withTransportSecurity(response, url);
  try {
    if (url.pathname !== MCP_ROUTE) {
      return finish(jsonResponse({ error: 'Not found' }, 404));
    }

    const mcpHandler = getMcpHandler(request, env, url);

    // Preflight requests never execute tools; handler validates Host & Origin before answering.
    if (request.method.toUpperCase() === 'OPTIONS') {
      const preflight = await mcpHandler.fetch(request);
      return attachMcpSecurityHeaders(preflight, url);
    }

    // Fail fast on oversized payloads before authenticating.
    const contentLength = Number.parseInt(request.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_MCP_REQUEST_BODY_BYTES) {
      return finish(jsonResponse({ error: 'Payload too large' }, 413));
    }

    // Enforce strict owner-only authentication (Cloudflare Access JWT in prod, Bearer token in localhost dev).
    const auth = await authenticateMcpOwner(request, env, options?.jwksLoader);
    if (!auth.ok) {
      return finish(
        jsonResponse(
          { error: auth.error },
          auth.status,
          auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="my-library-mcp"' } : {},
        ),
      );
    }

    // Enforce general per-owner request rate limit when bound.
    if (env.MCP_RATE_LIMITER) {
      const outcome = await env.MCP_RATE_LIMITER.limit({ key: `mcp:req:${auth.identity.email}` });
      if (!outcome.success) {
        return finish(
          jsonResponse(
            { error: 'Rate limit exceeded. Please retry shortly.' },
            429,
            { 'Retry-After': '60' },
          ),
        );
      }
    }

    // Pre-parse the body under our own ceiling. Without `parsedBody`, the agents/SDK legacy (2025-era)
    // routing and its compatibility transport re-read the body with the SDK default 4 MiB limit,
    // so 2025-era clients would be rejected well below MAX_MCP_REQUEST_BODY_BYTES.
    // The body is read from a clone so the original request stays readable for the SDK.
    let parsedBody: unknown;
    if (request.method.toUpperCase() === 'POST') {
      const body = await readBodyWithLimit(request.clone(), MAX_MCP_REQUEST_BODY_BYTES);
      if (body === null) {
        return finish(jsonResponse({ error: 'Payload too large' }, 413));
      }
      parsedBody = parseJsonOrUndefined(body.text);
      if (body.byteLength > MAX_JSON_UPLOAD_BYTES && !fitsUploadBudget(parsedBody)) {
        return finish(jsonResponse({ error: 'Payload too large' }, 413));
      }
    }

    const response = await mcpHandler.fetch(request, {
      ...(parsedBody !== undefined ? { parsedBody } : {}),
      authInfo: {
        token: 'verified-cf-access',
        clientId: auth.identity.subject,
        scopes: ['documents:read', 'documents:write'],
        extra: {
          env,
          ownerEmail: auth.identity.email,
        } satisfies McpRequestAuthExtra,
      },
    });

    return attachMcpSecurityHeaders(response, url);
  } catch (error) {
    // Log only sanitized error message; never log request body, HTML content, or headers.
    console.error('MCP worker error:', error instanceof Error ? error.message : 'unknown error');
    return finish(jsonResponse({ error: 'Internal server error' }, 500));
  }
}

export default {
  async fetch(request: Request, env: BaseWorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleMcpWorkerFetch(request, env, ctx);
  },
} satisfies ExportedHandler<BaseWorkerEnv>;
