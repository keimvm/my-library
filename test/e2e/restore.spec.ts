import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { fileSha256 } from '../../scripts/backup.mjs';
import { restoreBackup } from '../../scripts/restore.mjs';

test('Wrangler restores long search columns, chunks and migration history into a local D1', async ({}, testInfo) => {
  const dir = testInfo.outputPath('recovery');
  const database = 'restore-test';
  const key = 'docs/abcdef23/v1-sample.html';
  const file = path.join(dir, 'r2-objects', key);
  mkdirSync(path.dirname(file), { recursive: true });
  const text = "あいうえお'𠮷;É".repeat(8_000);
  writeFileSync(file, `<p>${text}</p>`);
  const hash = fileSha256(file);
  const sqlFile = path.join(dir, database + '.sql');
  const body = text.replaceAll("'", "''");
  const lower = body.toLowerCase();
  writeFileSync(sqlFile, [
    'PRAGMA defer_foreign_keys=TRUE;',
    'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);',
    "INSERT INTO d1_migrations VALUES (10,'0010_search_lower.sql');",
    'CREATE TABLE documents (id TEXT PRIMARY KEY, r2_key TEXT, content_sha256 TEXT, format TEXT, search_text TEXT NOT NULL, search_lower TEXT);',
    `INSERT INTO documents VALUES ('abcdef23','${key}','${hash}','html','${body}','${lower}');`,
    'CREATE TABLE document_search_chunks (document_id TEXT REFERENCES documents(id), part INTEGER, search_text TEXT NOT NULL, search_lower TEXT, PRIMARY KEY(document_id,part));',
    `INSERT INTO document_search_chunks VALUES ('abcdef23',1,'${body}',NULL);`,
    `INSERT INTO document_search_chunks VALUES ('abcdef23',2,'${body}','${lower}');`,
    'CREATE INDEX idx_doc ON documents(format);',
  ].join('\n'));
  const sqlSha256 = fileSha256(sqlFile);
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    database, sqlSha256, documents: [{ id: 'abcdef23', r2_key: key, content_sha256: hash, format: 'html' }],
  }));
  const config = path.join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name: database, compatibility_date: '2026-04-01',
    d1_databases: [{ binding: 'DB', database_name: database, database_id: '00000000-0000-0000-0000-000000000001' }],
  }));
  const executable = path.resolve('node_modules/.bin/wrangler');
  function local(args: string[]) {
    const flags = args.map(arg => arg === '--remote' ? '--local' : arg);
    expect(flags).toContain('--local');
    return execFileSync(executable, [...flags, '--config', config], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    });
  }
  expect(restoreBackup({ from: dir, apply: true, database, bucket: 'restore-sample' }, local)).toBe(1);
  expect(fileSha256(sqlFile)).toBe(sqlSha256);
  const query = `SELECT length(CAST(d.search_text AS BLOB)) AS bytes,
      d.search_text = a.search_text AND d.search_text = b.search_text AS originals,
      d.search_lower = b.search_lower AND a.search_lower IS NULL AS lowercase,
      substr(d.search_lower, -8) AS tail,
      (SELECT seq FROM sqlite_sequence WHERE name = 'd1_migrations') AS seq
    FROM documents d INDEXED BY idx_doc
    JOIN document_search_chunks a ON a.document_id = d.id AND a.part = 1
    JOIN document_search_chunks b ON b.document_id = d.id AND b.part = 2`;
  const result = JSON.parse(local(['d1', 'execute', database, '--local', '--command', query, '--json']));
  expect(result[0].results).toEqual([{
    bytes: Buffer.byteLength(text), originals: 1, lowercase: 1, tail: "いうえお'𠮷;é", seq: 10,
  }]);
  expect(readFileSync(file, 'utf8')).toBe(`<p>${text}</p>`);
});
