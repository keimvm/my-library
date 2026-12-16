#!/usr/bin/env node
/**
 * Proves that the repository and trash purge checks catch what they claim to: breaks each invariant on
 * purpose, runs the matching checks, and expects them to fail. Restores the tree via git after
 * every mutation, so run it on a clean working tree (untracked files are fine).
 *
 * Usage: npm run test:mutations   (after npm run build:assets)
 * Add a mutation here whenever you add or change an invariant check.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST = 'test/unit/repo-invariants.test.ts';
const PURGE_TEST = 'test/unit/trash-purge.test.ts';
const migrationCount = readdirSync(path.join(ROOT, 'migrations')).filter(name => name.endsWith('.sql')).length;
const migrationNumber = (offset) => String(migrationCount + offset).padStart(4, '0');

const replace = (rel, from, to) => () => {
  const file = path.join(ROOT, rel);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${rel}: mutation anchor not found: ${from}`);
  writeFileSync(file, text.replace(from, to));
};

const create = (rel, text) => () => {
  const file = path.join(ROOT, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const addDependency = () => {
  const file = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.dependencies.hono = '^4.0.0';
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
};

const SHELL_CSP_TAIL = `"frame-src 'none'",\n  "child-src 'none'",\n  "worker-src 'none'",\n  "object-src 'none'",\n  "form-action 'none'",\n  'base-uri about:',\n  "frame-ancestors`;

const MUTATIONS = [
  ['M01', 'INV-01', 'admin preview_urls true', replace('src/workers/admin/wrangler.jsonc', '"preview_urls": false', '"preview_urls": true')],
  ['M02', 'INV-01', 'viewer gains a Durable Object binding', replace('src/workers/viewer/wrangler.jsonc', '"preview_urls": false,', '"preview_urls": false,\n  "durable_objects": { "bindings": [{ "name": "X", "class_name": "X" }] },')],
  ['M03', 'INV-01', 'admin served on workers.dev', replace('src/workers/admin/wrangler.jsonc', '"workers_dev": false', '"workers_dev": true')],
  ['M04', 'INV-01', 'local-dev auth mode in production vars', replace('src/workers/viewer/wrangler.jsonc', '"AUTH_MODE": "cloudflare-access"', '"AUTH_MODE": "local-dev"')],
  ['M05', 'INV-01', 'MCP direct OAuth flag is "yes"', replace('src/workers/mcp/wrangler.jsonc', '"MCP_ALLOW_DIRECT_OWNER_OAUTH": "true"', '"MCP_ALLOW_DIRECT_OWNER_OAUTH": "yes"')],
  ['M06', 'INV-02', 'portal token stored as a var', replace('src/workers/mcp/wrangler.jsonc', '"MAX_MCP_HTML_BYTES": "5242880",\n    "MAX', '"MAX_MCP_HTML_BYTES": "5242880",\n    "MCP_PORTAL_TOKEN": "x",\n    "MAX')],
  ['M07', 'INV-02', 'backups/ no longer ignored', replace('.gitignore', 'backups/\n', '')],
  ['M08', 'INV-03', 'inner meta CSP allows connect-src self', replace('src/shared/security.ts', `"img-src data: blob:",\n  "font-src data:",\n  "media-src data:",\n  "connect-src 'none'"`, `"img-src data: blob:",\n  "font-src data:",\n  "media-src data:",\n  "connect-src 'self'"`)],
  ['M09', 'INV-03', 'shell CSP drops webrtc block', replace('src/shared/security.ts', `"connect-src 'none'",\n  "webrtc 'block'",\n  ${SHELL_CSP_TAIL}`, `"connect-src 'none'",\n  ${SHELL_CSP_TAIL}`)],
  ['M10', 'INV-03', 'Permissions-Policy stops denying usb', replace('src/shared/security.ts', "'usb=()', ", '')],
  ['M11', 'INV-03', 'iframe gains allow-same-origin', replace('src/workers/viewer/index.ts', `'' : 'allow-scripts'}"`, `'' : 'allow-scripts allow-same-origin'}"`)],
  ['M12', 'INV-03', 'consent button re-mounts with allow-forms', replace('src/workers/viewer/index.ts', "interactive.setAttribute('sandbox', 'allow-scripts');", "interactive.setAttribute('sandbox', 'allow-scripts allow-forms');")],
  ['M13', 'INV-03', 'risky documents no longer need consent', replace('src/workers/viewer/index.ts', 'requireScriptConsent: documentRequiresScriptConsent(rawHtml),', 'requireScriptConsent: false,')],
  ['M14', 'INV-03', 'comments end only at -->', replace('src/shared/html.ts', String.raw`const HTML_COMMENT_SOURCE = '<!--(?:-?>|(?!-?>)(?:(?!--!?>)[\\s\\S])*(?:--!?>|$))';`, String.raw`const HTML_COMMENT_SOURCE = '<!--[\\s\\S]*?(?:-->|$)';`)],
  ['M15', 'INV-04', 'opening a document marks it read', replace('src/workers/viewer/index.ts', '  const rawHtml = await object.text();', '  if (!doc.deleted_at) await markDocumentReadByViewer(env.DB, doc.id, doc.updated_at);\n  const rawHtml = await object.text();')],
  ['M16', 'INV-04', 'read form ignores the shown version', replace('src/workers/viewer/index.ts', 'await markDocumentReadByViewer(env.DB, doc.id, readUpdatedAt);', 'await markDocumentReadByViewer(env.DB, doc.id, doc.updated_at);')],
  ['M17', 'INV-05', 'state patch can touch trashed rows', replace('src/shared/db.ts', 'WHERE id = ? AND deleted_at IS NULL`)\n', 'WHERE id = ?`)\n')],
  ['M18', 'INV-05', 'permanent delete without trash guard', replace('src/shared/db.ts', "'DELETE FROM documents WHERE id = ? AND deleted_at = ? AND version = ?'", "'DELETE FROM documents WHERE id = ? AND version = ?'")],
  ['M19', 'INV-06', 'destructive migration', create(`migrations/${migrationNumber(1)}_drop.sql`, 'DROP TABLE r2_cleanup_queue;\n')],
  ['M20', 'INV-06', 'migration numbering gap', create(`migrations/${migrationNumber(2)}_gap.sql`, 'CREATE TABLE x (id TEXT);\n')],
  ['M21', 'INV-07', 'extensionless relative import', replace('src/workers/viewer/index.ts', "from '../../shared/db.js'", "from '../../shared/db'")],
  ['M22', 'INV-07', 'registration CLI resurrected', create('src/cli/index.ts', 'export {};\n')],
  // Built at runtime: INV-07 also scans scripts/ and must not see the retired route here.
  ['M23', 'INV-07', 'retired ingest route resurrected', replace('src/workers/admin/index.ts', 'const DOCUMENT_ROUTE', `const INGEST_ROUTE = '${['', 'api', 'ingest', 'documents'].join('/')}';\nconst DOCUMENT_ROUTE`)],
  ['M24', 'INV-07', 'worker logs the HTML body', replace('src/workers/viewer/index.ts', '  const rawHtml = await object.text();', '  const rawHtml = await object.text();\n  console.log(rawHtml);')],
  ['M25', 'INV-08', 'new runtime dependency', addDependency],
  ['M26', 'INV-08', 'modification notice removed', replace('web/console.js', ' * Modifications for My Library (2026):', ' * Changes:')],
  ['M27', 'INV-08', 'unclassified new web file', create('web/new-helper.js', '// helper\n')],
  ['M28', 'trash-purge', 'purge a newly trashed revision with the old deadline',
    replace('src/shared/db.ts', 'DELETE FROM documents WHERE id = ? AND deleted_at = ? AND version = ?',
      'DELETE FROM documents WHERE id = ? AND deleted_at >= ? AND version = ?')],
  ['M29', 'trash-purge', 'skip documents exactly 30 days old',
    replace('src/shared/db.ts', 'deleted_at IS NOT NULL AND deleted_at <= ?', 'deleted_at IS NOT NULL AND deleted_at < ?')],
  ['M30', 'trash-purge', 'sweep keys still referenced by surviving rows',
    replace('src/shared/db.ts', 'WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.r2_key = q.r2_key)', 'WHERE 1 = 1')],
  ['M31', 'trash-purge', 'forget the cleanup queue before R2 confirms deletion',
    replace('src/shared/db.ts', 'await bucket.delete(keys);',
      "await db.prepare('DELETE FROM r2_cleanup_queue').run();\n    await bucket.delete(keys);")],
];

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const runChecks = (pattern) => {
  const targets = pattern
    ? ['--test-name-pattern', pattern, pattern === 'trash-purge' ? PURGE_TEST : TEST]
    : [TEST, PURGE_TEST];
  return spawnSync('npx', ['tsx', '--test', ...targets], { cwd: ROOT, encoding: 'utf8' });
};
const restore = () => {
  git('checkout', '--', '.');
  git('clean', '-fdq', '--', 'src', 'migrations', 'web', 'themes');
};

if (git('status', '--porcelain', '--untracked-files=no').trim()) {
  console.error('The working tree has uncommitted changes to tracked files; commit or stash them first.');
  process.exit(1);
}
if (runChecks().status !== 0) {
  console.error('The invariant checks already fail without any mutation; fix them first.');
  process.exit(1);
}

let missed = 0;
for (const [id, invariant, label, apply] of MUTATIONS) {
  try {
    apply();
    const result = runChecks(invariant);
    const caught = invariant === 'trash-purge'
      ? result.status === 1 && result.stdout.includes('自動削除の反例') && result.stdout.includes('ERR_ASSERTION')
      : result.status !== 0;
    const failed = result.stdout.split('\n').find((line) => line.trimStart().startsWith(`✖ ${invariant}`))?.trim() ?? '';
    console.log(`${id} ${invariant} ${caught ? 'CAUGHT' : 'MISSED'}  ${label}  ${failed}`);
    if (!caught) missed += 1;
  } finally {
    restore();
  }
}
console.log(`${MUTATIONS.length - missed}/${MUTATIONS.length} mutations caught`);
process.exit(missed ? 1 : 0);
