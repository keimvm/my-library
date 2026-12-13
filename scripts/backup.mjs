#!/usr/bin/env node
/**
 * Backs up the production My Library data to a local directory:
 * 1. Full SQL export of the remote D1 database (`wrangler d1 export --remote`).
 * 2. Every R2 object that the exported SQL references in `documents.r2_key`
 *    (`wrangler r2 object get --remote`), each checked against the exported `content_sha256`.
 *
 * The R2 keys come from the export itself, not from a second query, so the SQL and the HTML bodies
 * describe the same moment. If a document changes after the export, its old object may be gone or
 * differ; the backup then fails instead of reporting success, and should be rerun.
 *
 * Uses the Wrangler login (or CLOUDFLARE_API_TOKEN) of the current shell. Read-only on Cloudflare.
 *
 * Usage:
 *   node scripts/backup.mjs [--out backups/<YYYYMMDD-HHMMSS>] \
 *     [--database my-library-db] [--bucket my-library-documents]
 *
 * Output layout:
 *   <out>/my-library-db.sql
 *   <out>/r2-objects/<r2_key>      (e.g. r2-objects/docs/<id>/v3-xxxx.html)
 *   <out>/manifest.json
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wranglerBin = path.join(repoRoot, 'node_modules', '.bin', 'wrangler');
const wranglerConfig = path.join(repoRoot, 'src', 'workers', 'admin', 'wrangler.production.jsonc');

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      opts[arg.slice(2)] = true;
    } else {
      opts[arg.slice(2)] = next;
      i += 1;
    }
  }
  return opts;
}

function timestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-`
    + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function wrangler(args, options = {}) {
  return execFileSync(wranglerBin, [...args, '--config', wranglerConfig], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
}

/** R2 keys are generated as docs/<id>/v<n>-<random>.html; refuse anything that could escape <out>. */
export function safeObjectPath(baseDir, key) {
  if (
    typeof key !== 'string'
    || key.startsWith('/')
    || !/^[A-Za-z0-9_./-]+$/.test(key)
    || key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Unexpected R2 key: ${JSON.stringify(key)}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, key);
  if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new Error(`R2 key escapes backup directory: ${JSON.stringify(key)}`);
  }
  return resolvedTarget;
}

/** Documents (id, r2_key, content_sha256) recorded in a `wrangler d1 export` SQL file. */
export function readExportedDocuments(sqlFile) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(sqlFile, 'utf8'));
    return db
      .prepare('SELECT id, r2_key, content_sha256 FROM documents ORDER BY id')
      .all()
      .map((row) => ({ id: row.id, r2_key: row.r2_key, content_sha256: row.content_sha256 }));
  } finally {
    db.close();
  }
}

/** SHA-256 hex of a downloaded object, comparable to documents.content_sha256. */
export function fileSha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function main() {
  process.umask(0o077);
  const opts = parseArgs(process.argv.slice(2));
  const database = typeof opts.database === 'string' ? opts.database : 'my-library-db';
  const bucket = typeof opts.bucket === 'string' ? opts.bucket : 'my-library-documents';
  const outDir = path.resolve(repoRoot, typeof opts.out === 'string' ? opts.out : path.join('backups', timestamp()));
  const objectsDir = path.join(outDir, 'r2-objects');
  mkdirSync(path.dirname(outDir), { recursive: true });
  mkdirSync(outDir, { mode: 0o700 });
  mkdirSync(objectsDir);

  console.log(`[1/2] Exporting D1 "${database}" ...`);
  const sqlFile = path.join(outDir, `${database}.sql`);
  wrangler(['d1', 'export', database, '--remote', '--output', sqlFile]);

  console.log(`[2/2] Downloading R2 objects from "${bucket}" ...`);
  const rows = readExportedDocuments(sqlFile);
  const failures = [];
  for (const [index, row] of rows.entries()) {
    const file = safeObjectPath(objectsDir, row.r2_key);
    mkdirSync(path.dirname(file), { recursive: true });
    console.log(`  (${index + 1}/${rows.length}) ${row.r2_key}`);
    try {
      wrangler(['r2', 'object', 'get', `${bucket}/${row.r2_key}`, '--remote', '--file', file], { capture: true });
    } catch {
      failures.push(`${row.id}: ${row.r2_key} could not be downloaded`);
      continue;
    }
    if (fileSha256(file) !== row.content_sha256) {
      failures.push(`${row.id}: ${row.r2_key} does not match content_sha256`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `Backup incomplete: ${failures.length} of ${rows.length} documents cannot be restored from this export `
        + `(probably updated during the backup). Rerun the backup.\n  ${failures.join('\n  ')}`,
    );
  }

  writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify({ createdAt: new Date().toISOString(), database, bucket, documents: rows }, null, 2)}\n`,
  );
  console.log(`\nBackup complete: ${outDir} (${rows.length} documents)`);
  console.log('It contains private documents: keep it out of Git and in encrypted storage.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
