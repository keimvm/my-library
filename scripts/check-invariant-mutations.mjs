#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' });
const gitDir = git('rev-parse', '--absolute-git-dir').trim();
const TEST = 'test/unit/repo-invariants.test.ts';
const PURGE_TEST = 'test/unit/trash-purge.test.ts';
const migrationCount = readdirSync(path.join(REPO, 'migrations')).filter((name) => name.endsWith('.sql')).length;
const migrationNumber = (offset) => String(migrationCount + offset).padStart(4, '0');

const replace = (rel, from, to) => (root) => {
  const file = path.join(root, rel);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${rel}: mutation anchor not found: ${from}`);
  writeFileSync(file, text.replace(from, to));
};

const create = (rel, text) => (root) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const addDependency = (root) => {
  const file = path.join(root, 'package.json');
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
  ['M32', 'INV-03', 'split console script grants same-origin access',
    replace('web/console/cards.js', 'function renderCards({', "const sandbox = 'allow-same-origin';\nfunction renderCards({")],
  ['M33', 'INV-07', 'split console script calls the retired registration API',
    replace('web/console/pages.js', '/api/owner/documents?', ['', 'api', 'ingest', 'documents?'].join('/'))],
  ['M34', 'INV-08', 'split console script loses its modification notice',
    replace('web/console/upload.js', ' * Modifications for My Library (2026):', ' * Changes:')],
  ['M35', 'INV-03', 'any site may frame the embedded shell',
    replace('src/shared/security.ts', `"frame-ancestors 'self'")`, '"frame-ancestors *")')],
  ['M36', 'INV-03', 'the viewer origin honors ?embed=1',
    replace('src/workers/viewer/index.ts', '!action && shellOrigin === env.ADMIN_ORIGIN &&', '!action &&')],
  ['M37', 'INV-03', 'direct links become frameable',
    replace('src/workers/viewer/index.ts', "embedded ? EMBEDDED_SHELL_CSP : buildViewerDocumentCsp(env.ADMIN_ORIGIN)", 'EMBEDDED_SHELL_CSP')],
  ['M38', 'INV-03', 'the console frames other origins',
    replace('src/shared/security.ts', `"frame-src 'self'"`, `"frame-src 'self' https:"`)],
  ['M39', 'INV-03', 'embedded documents skip the consent check',
    replace('src/workers/viewer/index.ts', '...documentOptions, updatedAt', '...documentOptions, requireScriptConsent: false, updatedAt')],
  ['M40', 'INV-05', 'legacy search backfill writes to trashed rows',
    create('src/shared/legacy-backfill.ts',
      "export const sql = `UPDATE documents SET search_meta = ?, search_text = ? WHERE id = ? AND search_meta = ''`;\n")],
];

function snapshot(root) {
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    '.gitignore', 'LICENSE', 'NOTICE', 'package.json', 'tsconfig.json',
    'fonts', 'migrations', 'scripts', 'src', 'test/unit', 'themes', 'web');
  for (const rel of files.split('\0')) {
    if (!rel || /^(?:\.env|\.dev\.vars|wrangler\.production\.jsonc)/.test(path.basename(rel))) continue;
    const source = path.join(REPO, rel);
    const stat = lstatSync(source, { throwIfNoEntry: false });
    if (!stat) continue; // Unstaged deletion.
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${rel}`);
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  execFileSync(process.execPath, ['scripts/build-assets.mjs'], { cwd: root, stdio: 'inherit' });
}

function runChecks(cwd, pattern) {
  const targets = pattern
    ? ['--test-name-pattern', pattern, pattern === 'trash-purge' ? PURGE_TEST : TEST]
    : [TEST, PURGE_TEST];
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=spec', ...targets], {
    cwd, encoding: 'utf8',
    // INV-02 checks the real index for tracked secrets, even in the temporary copy.
    env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: cwd },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Tests terminated by ${result.signal}`);
  return result;
}

function main(dir) {
  symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const baseline = path.join(dir, 'baseline');
  snapshot(baseline);
  const initial = runChecks(baseline);
  if (initial.status !== 0) {
    console.error(initial.stdout, initial.stderr);
    throw new Error('The invariant checks already fail without any mutation.');
  }

  let missed = 0;
  for (const [id, invariant, label, apply] of MUTATIONS) {
    const copy = path.join(dir, id);
    cpSync(baseline, copy, { recursive: true });
    apply(copy);
    const result = runChecks(copy, invariant);
    const failed = stripVTControlCharacters(result.stdout).split('\n')
      .find((line) => line.trimStart().startsWith(`✖ ${invariant} `));
    const caught = result.status === 1 && failed &&
      (invariant !== 'trash-purge' || (result.stdout.includes('自動削除の反例') && result.stdout.includes('ERR_ASSERTION')));
    console.log(`${id} ${invariant} ${caught ? 'CAUGHT' : 'MISSED'}  ${label}  ${failed?.trim() ?? ''}`);
    if (!caught) {
      console.error(result.stdout, result.stderr);
      missed += 1;
    }
  }
  console.log(`${MUTATIONS.length - missed}/${MUTATIONS.length} mutations caught`);
  if (missed) process.exitCode = 1;
}

const dir = mkdtempSync(path.join(tmpdir(), 'my-library-mutations-'));
try {
  main(dir);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
