/**
 * Repository-level invariants from AGENTS.md section 4/5 that no behavioral test covered.
 * Each test names the invariant it enforces (INV-xx) so AGENTS.md can point here instead of
 * restating the rule in prose. When a check fails, fix the code; change the check only when the
 * invariant itself is deliberately changed (and update AGENTS.md in the same commit).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import adminWorker from '../../src/workers/admin/index.js';
import viewerWorker from '../../src/workers/viewer/index.js';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import { createDocument, updateDocument } from '../../src/shared/db.js';
import { documentRequiresScriptConsent, prepareDocumentForViewer } from '../../src/shared/html.js';
import {
  ADMIN_CSP,
  baseSecurityHeaders,
  buildViewerDocumentCsp,
  EMBEDDED_SHELL_CSP,
  VIEWER_INNER_META_CSP,
  VIEWER_SHELL_CSP,
} from '../../src/shared/security.js';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import { MemoryR2, SqliteD1 } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

function listFiles(relDir: string, filter: (rel: string) => boolean = () => true): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(path.join(ROOT, rel))) {
      const child = path.posix.join(rel, name);
      if (statSync(path.join(ROOT, child)).isDirectory()) walk(child);
      else if (filter(child)) out.push(child);
    }
  };
  walk(relDir);
  return out.sort();
}

/** Source files under src/, excluding build output. */
const sourceFiles = () => listFiles('src', (rel) => rel.endsWith('.ts') && !rel.startsWith('src/generated/'));

function readJsonc(rel: string): Record<string, any> {
  const parsed = ts.parseConfigFileTextToJson(rel, read(rel));
  assert.equal(parsed.error, undefined, `${rel} must be valid JSONC`);
  return parsed.config;
}

/** Code with // and /* comments removed, so prose about a forbidden token does not count. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function cspDirectives(csp: string): Map<string, string> {
  return new Map(
    csp.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
      const [name, ...values] = part.split(/\s+/);
      return [name, values.join(' ')];
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// INV-01 Origin separation and Wrangler configuration
// ---------------------------------------------------------------------------------------------

const WORKERS = {
  admin: 'src/workers/admin/wrangler.jsonc',
  viewer: 'src/workers/viewer/wrangler.jsonc',
  mcp: 'src/workers/mcp/wrangler.jsonc',
} as const;

test('INV-01 every Worker keeps preview_urls off, its own origin, and production-only auth mode', () => {
  const configs = Object.fromEntries(Object.entries(WORKERS).map(([key, rel]) => [key, readJsonc(rel)]));
  const names = new Set<string>();
  for (const [key, config] of Object.entries(configs)) {
    assert.equal(config.preview_urls, false, `${key}: "preview_urls" must be false`);
    assert.equal(config.vars?.AUTH_MODE, 'cloudflare-access', `${key}: production AUTH_MODE must be cloudflare-access`);
    for (const [envName, envConfig] of Object.entries<Record<string, any>>(config.env ?? {})) {
      if (envConfig.vars?.AUTH_MODE === 'local-dev') {
        assert.equal(envName, 'local', `${key}: AUTH_MODE "local-dev" is allowed only in env.local`);
      }
      assert.notEqual(envConfig.preview_urls, true, `${key}: env.${envName} must not enable preview_urls`);
    }
    for (const forbidden of ['durable_objects', 'containers', 'kv_namespaces', 'queues', 'hyperdrive']) {
      assert.equal(config[forbidden], undefined, `${key}: "${forbidden}" is outside the allowed stack`);
    }
    names.add(config.name);
  }
  assert.equal(names.size, 3, 'the three Workers must have distinct names');

  assert.equal(configs.admin.workers_dev, false, 'admin must not be reachable on workers.dev');
  assert.ok(
    configs.admin.routes?.some((route: { custom_domain?: boolean }) => route.custom_domain === true),
    'admin must be served from its custom domain',
  );
  assert.equal(configs.viewer.workers_dev, true);
  assert.equal(configs.mcp.workers_dev, true);

  const origins = ['ADMIN_ORIGIN', 'VIEWER_ORIGIN', 'MCP_ORIGIN'].map((k) => configs.mcp.vars[k]);
  assert.equal(new Set(origins.map((o: string) => new URL(o).origin)).size, 3, 'the three origins must differ');
});

test('INV-01 MCP direct OAuth flag is an explicit "true" or "false"', () => {
  const vars = readJsonc(WORKERS.mcp).vars;
  assert.ok(['true', 'false'].includes(vars.MCP_ALLOW_DIRECT_OWNER_OAUTH));
});

// ---------------------------------------------------------------------------------------------
// INV-02 Secrets never live in tracked config
// ---------------------------------------------------------------------------------------------

test('INV-02 wrangler vars carry no secrets, and secret paths stay ignored and untracked', () => {
  for (const [key, rel] of Object.entries(WORKERS)) {
    const config = readJsonc(rel);
    for (const name of Object.keys(config.vars ?? {})) {
      // Client IDs and AUDs are public identifiers; the portal token and API tokens are secrets.
      assert.ok(
        !/(^MCP_PORTAL_TOKEN$|SECRET|API_TOKEN|PASSWORD|PRIVATE_KEY)/.test(name),
        `${key}: "${name}" must be a Workers Secret, not a var`,
      );
      assert.ok(!name.startsWith('LOCAL_DEV_'), `${key}: ${name} belongs only in env.local`);
    }
  }

  const gitignore = read('.gitignore').split('\n').map((line) => line.trim());
  for (const pattern of ['.env', '.env.*', '.dev.vars', 'config/access.local.json', 'config/mcp-portal.local.json', 'config/*.secret.json', 'backups/']) {
    assert.ok(gitignore.includes(pattern), `.gitignore must list ${pattern}`);
  }

  let tracked: string[];
  try {
    tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n');
  } catch {
    return; // Not a git checkout (e.g. an exported tree); the .gitignore check above still applies.
  }
  const leaked = tracked.filter((file) =>
    /^(\.env(\..*)?|\.dev\.vars|config\/.*\.local\.json|config\/.*\.secret\.json|backups\/.*)$/.test(file)
    && file !== '.env.example');
  assert.deepEqual(leaked, [], 'secret files must never be committed');
});

// ---------------------------------------------------------------------------------------------
// INV-03 Viewer isolation: sandbox attribute and both CSP layers
// ---------------------------------------------------------------------------------------------

const ADMIN_ORIGIN = 'http://admin.localhost:8787';
const VIEWER_ORIGIN = 'http://viewer.localhost:8788';
const TOKEN = 'local-dev-owner-session-token';

function localEnv(db: SqliteD1, r2: MemoryR2): BaseWorkerEnv {
  return {
    DB: db as unknown as D1Database,
    DOCUMENTS_BUCKET: r2 as unknown as R2Bucket,
    AUTH_MODE: 'local-dev',
    OWNER_EMAIL: 'owner@example.com',
    ADMIN_ORIGIN,
    VIEWER_ORIGIN,
    LOCAL_DEV_OWNER_TOKEN: TOKEN,
  };
}

const ownerGet = (origin: string, pathName: string) =>
  new Request(`${origin}${pathName}`, { headers: { cookie: `${LOCAL_OWNER_COOKIE}=${TOKEN}` } });

const REQUIRED_NONE = ['default-src', 'connect-src', 'frame-src', 'child-src', 'worker-src', 'object-src'];

function assertIsolatingCsp(label: string, csp: string, formAction?: string) {
  const directives = cspDirectives(csp);
  for (const name of REQUIRED_NONE) {
    assert.equal(directives.get(name), "'none'", `${label}: ${name} must be 'none'`);
  }
  assert.equal(directives.get('webrtc'), "'block'", `${label}: webrtc must be 'block'`);
  if (formAction !== undefined) {
    assert.equal(directives.get('form-action'), formAction, `${label}: form-action`);
  }
}

test('INV-03 both CSP layers keep network, frames, workers, objects, and WebRTC blocked', () => {
  assertIsolatingCsp('VIEWER_SHELL_CSP', VIEWER_SHELL_CSP, "'none'");
  assertIsolatingCsp('buildViewerDocumentCsp', buildViewerDocumentCsp(ADMIN_ORIGIN), `'self' ${ADMIN_ORIGIN}`);
  assertIsolatingCsp('EMBEDDED_SHELL_CSP', EMBEDDED_SHELL_CSP, "'none'");
  assertIsolatingCsp('VIEWER_INNER_META_CSP', VIEWER_INNER_META_CSP, "'none'");
  assert.equal(cspDirectives(VIEWER_INNER_META_CSP).get('img-src'), 'data: blob:', 'documents must not load HTTP(S) images');
});

test('INV-03 Permissions-Policy keeps powerful features denied', () => {
  const policy = baseSecurityHeaders("default-src 'none'").get('permissions-policy') ?? '';
  for (const feature of [
    'camera', 'microphone', 'geolocation', 'payment', 'usb', 'serial', 'hid', 'bluetooth',
    'clipboard-read', 'display-capture', 'publickey-credentials-get', 'publickey-credentials-create',
    'identity-credentials-get', 'otp-credentials', 'storage-access',
  ]) {
    assert.ok(policy.split(/,\s*/).includes(`${feature}=()`), `Permissions-Policy must deny ${feature}`);
  }
});

test('INV-03 /d/<id> on both origins serves the sandboxed shell with the expected sandbox and CSP', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const env = localEnv(db, r2);
  const ordinary = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'Calc', html: '<html><body><script>document.body.append(1+1)</script></body></html>',
  });
  const risky = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'Net', html: '<html><body><script>fetch("https://example.com")</script></body></html>',
  });

  const cases: Array<[string, { fetch: (r: Request, e: BaseWorkerEnv) => Promise<Response> }, string]> = [
    ['viewer', viewerWorker, VIEWER_ORIGIN],
    // The iOS home screen app opens documents on the admin origin through the same handler.
    ['admin', adminWorker as unknown as { fetch: (r: Request, e: BaseWorkerEnv) => Promise<Response> }, ADMIN_ORIGIN],
  ];
  for (const [label, worker, origin] of cases) {
    for (const [doc, expectedSandbox] of [[ordinary, 'allow-scripts'], [risky, '']] as const) {
      const res = await worker.fetch(ownerGet(origin, `/d/${doc.id}`), env);
      assert.equal(res.status, 200, `${label} /d/${doc.title}`);
      assertIsolatingCsp(`${label} shell header`, res.headers.get('content-security-policy') ?? '');
      const html = await res.text();
      const iframes = [...html.matchAll(/<iframe\b[\s\S]*?>/gi)].map((m) => m[0]);
      assert.equal(iframes.length, 1, `${label}: the shell has exactly one iframe`);
      assert.match(iframes[0], /\bid="document-sandbox"/);
      assert.equal(iframes[0].match(/\bsandbox="([^"]*)"/)?.[1], expectedSandbox, `${label} ${doc.title}: sandbox`);
      assert.match(iframes[0], /\breferrerpolicy="no-referrer"/);
      assert.match(iframes[0], /\bsrcdoc="/);
      // The opt-in button may only re-mount with allow-scripts.
      for (const value of html.matchAll(/setAttribute\(\s*'sandbox'\s*,\s*'([^']*)'\s*\)/g)) {
        assert.equal(value[1], 'allow-scripts');
      }
    }
  }
});

test('INV-03 only the console may frame a document, on its own origin, with the same sandbox and CSP', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const env = localEnv(db, r2);
  const ordinary = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'Calc', html: '<html><body><script>document.body.append(1+1)</script></body></html>',
  });
  const risky = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'Net', html: '<html><body><script>fetch("https://example.com")</script></body></html>',
  });
  const admin = adminWorker as unknown as { fetch: (r: Request, e: BaseWorkerEnv) => Promise<Response> };
  const framing = (res: Response) => [
    cspDirectives(res.headers.get('content-security-policy') ?? '').get('frame-ancestors'),
    res.headers.get('x-frame-options'),
  ];

  for (const [doc, expectedSandbox] of [[ordinary, 'allow-scripts'], [risky, '']] as const) {
    const res = await admin.fetch(ownerGet(ADMIN_ORIGIN, `/d/${doc.id}?embed=1`), env);
    assert.equal(res.status, 200);
    assert.deepEqual(framing(res), ["'self'", 'SAMEORIGIN'], 'only the console origin may frame the embedded shell');
    assertIsolatingCsp('embedded shell header', res.headers.get('content-security-policy') ?? '', "'none'");
    const html = await res.text();
    const iframes = [...html.matchAll(/<iframe\b[\s\S]*?>/gi)].map((m) => m[0]);
    assert.equal(iframes.length, 1, 'the embedded shell has exactly one iframe');
    assert.match(iframes[0], /\bid="document-sandbox"/);
    assert.equal(iframes[0].match(/\bsandbox="([^"]*)"/)?.[1], expectedSandbox, `embedded ${doc.title}: sandbox`);
    assert.match(iframes[0], /\breferrerpolicy="no-referrer"/);
    assert.match(iframes[0], /\bsrcdoc="/);
    for (const value of html.matchAll(/setAttribute\(\s*'sandbox'\s*,\s*'([^']*)'\s*\)/g)) {
      assert.equal(value[1], 'allow-scripts');
    }

    // Direct links on either origin, and the viewer even when asked to embed, stay unframeable.
    for (const [label, response] of [
      ['admin direct', await admin.fetch(ownerGet(ADMIN_ORIGIN, `/d/${doc.id}`), env)],
      ['viewer direct', await viewerWorker.fetch(ownerGet(VIEWER_ORIGIN, `/d/${doc.id}`), env)],
      ['viewer embed', await viewerWorker.fetch(ownerGet(VIEWER_ORIGIN, `/d/${doc.id}?embed=1`), env)],
    ] as const) {
      assert.deepEqual(framing(response), ["'none'", 'DENY'], label);
    }
  }
  assert.equal(cspDirectives(ADMIN_CSP).get('frame-src'), "'self'", 'the console frames nothing but its own origin');
  assert.equal(cspDirectives(ADMIN_CSP).get('frame-ancestors'), "'none'");
});

test('INV-03 no code grants the document iframe same-origin, forms, navigation, or popups', () => {
  const files = [...sourceFiles(), ...listFiles('web', (rel) => /\.(js|html)$/.test(rel))];
  const forbidden = /allow-(?:same-origin|forms|top-navigation|popups|modals|pointer-lock|downloads|storage-access)/;
  for (const rel of files) {
    const code = stripComments(read(rel));
    assert.ok(!forbidden.test(code), `${rel} must not grant ${code.match(forbidden)?.[0]}`);
  }
});

// Recurring eval finding (8 of 9 T2 runs, and the code before it): treating only `-->` as a comment end,
// or letting one comment stretch over later markup, hides executable markup from the guard placement,
// the consent check, and the tag stripper. Browsers end `<!-->`, `<!--->`, and `--!>` comments.
const COMMENT_EVASIONS = [
  '<!--><script>window.pc = new RTCPeerConnection()</script><!-- x --><!doctype html><html><head></head><body></body></html>',
  '<!--->< script ><script>window.pc = new RTCPeerConnection()</script><!-- x --><html><head></head></html>',
  '<!-- a --!><script>window.pc = new RTCPeerConnection()</script><!-- b --><!doctype html><html><head></head></html>',
  '<!-- a --><script>window.pc = new RTCPeerConnection()</script><!-- b --><!doctype html><html><head></head></html>',
  '<!doctype html><!-- a --><script>window.pc = new RTCPeerConnection()</script><!-- b --><head></head>',
];

test('INV-03 comment forms browsers close early cannot hide a script from the guard or the consent check', () => {
  const helpers = { mobileTables: '', mobileCalendar: '', figZoom: '' };
  for (const raw of COMMENT_EVASIONS) {
    assert.equal(documentRequiresScriptConsent(raw), true, `consent required: ${raw}`);
    const prepared = prepareDocumentForViewer(raw, VIEWER_INNER_META_CSP, helpers);
    const guard = prepared.indexOf("'RTCPeerConnection'");
    assert.ok(guard >= 0 && guard < prepared.indexOf('window.pc'), `guard first: ${raw}`);
  }
  const stripped = prepareDocumentForViewer('<!--><base href="https://evil.example/"><iframe src="x"></iframe>', VIEWER_INNER_META_CSP, helpers);
  assert.ok(!/<base href="https:|<iframe/i.test(stripped), 'tags after an early-closed comment must still be stripped');
});

// ---------------------------------------------------------------------------------------------
// INV-04 Read state changes only through the explicit read button, never by opening
// ---------------------------------------------------------------------------------------------

test('INV-04 opening a document keeps it unread; a read form for an older version does not mark the new one read', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const env = localEnv(db, r2);
  const doc = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'T', html: '<p>v1</p>',
  });
  const isRead = () => {
    const row = db.doc(doc.id) as { read_version_at: string | null; updated_at: string };
    return row.read_version_at !== null && row.read_version_at >= row.updated_at;
  };

  assert.equal((await viewerWorker.fetch(ownerGet(VIEWER_ORIGIN, `/d/${doc.id}`), env)).status, 200);
  assert.equal(isRead(), false, 'GET /d/<id> must not mark the document read');

  const staleUpdatedAt = doc.updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await updateDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, doc.id, { html: '<p>v2</p>' });

  const readPost = (updatedAt: string, fetchSite = 'same-origin') => new Request(`${VIEWER_ORIGIN}/d/${doc.id}/read`, {
    method: 'POST',
    headers: {
      cookie: `${LOCAL_OWNER_COOKIE}=${TOKEN}`,
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': fetchSite,
    },
    body: new URLSearchParams({ updated_at: updatedAt }),
  });

  assert.equal((await viewerWorker.fetch(readPost(staleUpdatedAt, 'cross-site'), env)).status, 403);
  assert.equal(isRead(), false);
  assert.equal((await viewerWorker.fetch(readPost(staleUpdatedAt), env)).status, 303);
  assert.equal(isRead(), false, 'a read form rendered for the old version must not mark the update read');

  const current = (db.doc(doc.id) as { updated_at: string }).updated_at;
  assert.equal((await viewerWorker.fetch(readPost(current), env)).status, 303);
  assert.equal(isRead(), true);
});

// ---------------------------------------------------------------------------------------------
// INV-05 Write SQL never touches trashed documents; only trashed rows are ever deleted
// ---------------------------------------------------------------------------------------------

/** SQL statements that intentionally run without a `deleted_at` predicate, with the reason. */
const UPDATE_WITHOUT_TRASH_GUARD: Record<string, string> = {
  // Search index backfill for rows migrated before 0003; harmless on trashed rows.
  "UPDATE documents SET search_meta = ?, search_text = ? WHERE id = ? AND search_meta = ''": 'index backfill',
};

function sqlStatements(code: string, verb: RegExp): string[] {
  const statements: string[] = [];
  for (const literal of code.matchAll(/(['`])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
    const text = literal[2].replace(/\s+/g, ' ').trim();
    if (verb.test(text)) statements.push(text);
  }
  return statements;
}

test('INV-05 every UPDATE on documents checks deleted_at, and DELETE only removes trashed rows', () => {
  let updates = 0;
  let deletes = 0;
  for (const rel of sourceFiles()) {
    const code = stripComments(read(rel));
    for (const sql of sqlStatements(code, /^UPDATE documents\b/i)) {
      updates += 1;
      if (Object.hasOwn(UPDATE_WITHOUT_TRASH_GUARD, sql)) continue;
      assert.match(sql.split(/\bWHERE\b/i)[1] ?? '', /\bdeleted_at\b/, `${rel}: "${sql}" must filter on deleted_at`);
    }
    for (const sql of sqlStatements(code, /^DELETE FROM documents\b/i)) {
      deletes += 1;
      assert.match(sql, /\bdeleted_at = \?/, `${rel}: "${sql}" may only delete a trashed row`);
    }
  }
  assert.ok(updates >= 5 && deletes >= 1, 'the SQL scan must find the document write statements');
});

// ---------------------------------------------------------------------------------------------
// INV-06 Migrations are append-only and backward compatible
// ---------------------------------------------------------------------------------------------

test('INV-06 migrations are contiguous 000N_*.sql files without destructive statements', () => {
  const files = readdirSync(path.join(ROOT, 'migrations')).sort();
  files.forEach((file, index) => {
    assert.match(file, /^\d{4}_[a-z0-9_]+\.sql$/, `${file}: name must be 000N_snake_case.sql`);
    assert.equal(Number(file.slice(0, 4)), index + 1, `${file}: numbering must be contiguous`);
  });
  for (const file of files.slice(1)) {
    const sql = read(`migrations/${file}`).replace(/--.*$/gm, '');
    assert.ok(
      !/\bDROP\s+(TABLE|COLUMN|INDEX)\b|\bRENAME\b|^\s*DELETE\s+FROM\b|^\s*UPDATE\b/im.test(sql),
      `${file}: migrations must keep existing data (no DROP / RENAME / DELETE / UPDATE)`,
    );
  }
});

// ---------------------------------------------------------------------------------------------
// INV-07 Code conventions and removed features
// ---------------------------------------------------------------------------------------------

test('INV-07 relative imports in src/ carry the .js extension', () => {
  for (const rel of sourceFiles()) {
    for (const m of read(rel).matchAll(/\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      assert.ok(m[1].endsWith('.js'), `${rel}: import "${m[1]}" must end with .js`);
    }
  }
});

test('INV-07 the retired registration CLI and /api/ingest stay removed', () => {
  assert.equal(existsSync(path.join(ROOT, 'src/cli')), false, 'src/cli must not come back');
  for (const rel of [...sourceFiles(), ...listFiles('web', (r) => /\.(js|html)$/.test(r)), ...listFiles('scripts')]) {
    assert.ok(!read(rel).includes('/api/ingest'), `${rel} must not reference /api/ingest`);
  }
});

test('INV-07 Worker logs never include bodies, tokens, or request data', () => {
  const sensitive = /\b(html|rawHtml|body|jwt|token|secret|authorization|bearer|cookie|headers|payload|request|form)\b/i;
  for (const rel of sourceFiles()) {
    const code = stripComments(read(rel));
    for (const m of code.matchAll(/console\.(?:log|info|warn|error|debug)\(([^;]*)\);/g)) {
      // Allowed: string/template literals and `error instanceof Error ? error.message : ...`.
      const args = m[1].replace(/(['`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
      assert.ok(!sensitive.test(args), `${rel}: console call "${m[0]}" may log sensitive data`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// INV-08 Dependencies and license notices
// ---------------------------------------------------------------------------------------------

/** Adding a dependency is a deliberate decision: extend this list in the same commit and say why. */
const ALLOWED_DEPENDENCIES = {
  dependencies: ['@modelcontextprotocol/server', 'agents', 'zod'],
  devDependencies: ['@cloudflare/workers-types', '@playwright/test', '@types/node', 'tsx', 'typescript', 'wrangler'],
};

test('INV-08 dependencies match the reviewed allowlist', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const field of ['dependencies', 'devDependencies'] as const) {
    assert.deepEqual(Object.keys(pkg[field] ?? {}).sort(), [...ALLOWED_DEPENDENCIES[field]].sort(), field);
  }
});

/** Files derived from HTML共有くん (Apache-2.0). Each must keep attribution and a modification notice. */
const UPSTREAM_DERIVED = [
  'themes/site/_base.css',
  'themes/site/light.css',
  'web/console.js',
  'web/console/cards.js',
  'web/console/dates.js',
  'web/console/menu.js',
  'web/console/move.js',
  'web/console/pages.js',
  'web/console/search.js',
  'web/console/swipe.js',
  'web/console/trash.js',
  'web/console/upload.js',
  'web/fig-zoom.js',
  'web/index.html',
  'web/mobile-calendar.js',
  'web/mobile-tables.js',
  'web/pull-to-refresh.js',
];
/** Files written for My Library. A new file under web/ or themes/site/ must be added to one list. */
const ORIGINAL = [
  'themes/site/dark.css',
  'web/app.webmanifest',
  'web/ask-ai.js',
  'web/favicon.ico',
  'web/icons/apple-touch-icon.png',
  'web/icons/favicon-32.png',
  'web/icons/icon-192.png',
  'web/icons/icon-512.png',
  'web/icons/icon-maskable-512.png',
  'web/theme-toggle.js',
];

test('INV-08 upstream-derived files keep attribution and a modification notice; LICENSE and NOTICE stay', () => {
  assert.ok(existsSync(path.join(ROOT, 'LICENSE')));
  assert.match(read('LICENSE'), /Apache License\s+Version 2\.0/);
  assert.match(read('NOTICE'), /HTML共有くん[\s\S]*Copyright 2026 Minoru Onda/);

  const actual = [...listFiles('web'), ...listFiles('themes/site')].filter((rel) => !rel.endsWith('.DS_Store')).sort();
  assert.deepEqual(actual, [...UPSTREAM_DERIVED, ...ORIGINAL].sort(), 'classify every web/ and themes/site/ file');

  for (const rel of UPSTREAM_DERIVED) {
    const head = read(rel).split('\n').slice(0, 15).join('\n');
    assert.match(head, /HTML共有くん/, `${rel}: keep the upstream attribution at the top`);
    assert.match(head, /Modifi/i, `${rel}: keep a modification notice at the top`);
  }
});
