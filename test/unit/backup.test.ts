import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileSha256, readExportedDocuments, safeObjectPath } from '../../scripts/backup.mjs';
import { restoreBackup } from '../../scripts/restore.mjs';
import { sha256Hex } from '../../src/shared/html.js';
import { samplePdf } from '../pdf.js';

test('backup safeObjectPath rejects leading slashes and traversal segments', () => {
  assert.match(safeObjectPath('/tmp/backup/r2', 'docs/abc123/v1-xyz.html'), /\/tmp\/backup\/r2\/docs\/abc123\/v1-xyz\.html$/);
  for (const bad of ['/etc/passwd', '../escape.html', 'docs/../escape.html', 'docs//double.html', 'docs/./dot.html']) {
    assert.throws(() => safeObjectPath('/tmp/backup/r2', bad));
  }
});

test('backup takes R2 keys and hashes from the exported SQL and hashes downloads the same way', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'backup-test-'));
  try {
    const sqlFile = path.join(dir, 'export.sql');
    writeFileSync(sqlFile, [
      'PRAGMA defer_foreign_keys=TRUE;',
      'CREATE TABLE documents (id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, content_sha256 TEXT NOT NULL);',
      "INSERT INTO \"documents\" VALUES('b','docs/b/v2-x.html','hash-b');",
      "INSERT INTO \"documents\" VALUES('a','docs/a/v1-y.html','hash-a');",
    ].join('\n'));
    assert.deepEqual(readExportedDocuments(sqlFile), [
      { id: 'a', r2_key: 'docs/a/v1-y.html', content_sha256: 'hash-a' },
      { id: 'b', r2_key: 'docs/b/v2-x.html', content_sha256: 'hash-b' },
    ]);

    const html = '<p>日本語の本文</p>';
    const objectFile = path.join(dir, 'object.html');
    writeFileSync(objectFile, html);
    assert.equal(fileSha256(objectFile), await sha256Hex(html));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function restoreFixture(t: TestContext, beforePdf = false) {
  const from = realpathSync(mkdtempSync(path.join(tmpdir(), 'restore-test-')));
  t.after(() => rmSync(from, { recursive: true, force: true }));
  const htmlKey = 'docs/abc/v1-text.html';
  const pdfKey = 'docs/xyz/v3-pdf.pdf';
  const html = path.join(from, 'r2-objects', htmlKey);
  const pdf = path.join(from, 'r2-objects', pdfKey);
  mkdirSync(path.dirname(html), { recursive: true });
  writeFileSync(html, '\uFEFF<p>非公開の資料</p>\r\n');
  const sql = path.join(from, 'original.sql');
  const columns = 'id TEXT PRIMARY KEY, r2_key TEXT, content_sha256 TEXT, deleted_at TEXT';
  const statements = [
    `CREATE TABLE documents (${columns}${beforePdf ? '' : ', format TEXT'});`,
    `INSERT INTO documents VALUES ('abc','${htmlKey}','${fileSha256(html)}',NULL${beforePdf ? '' : ",'html'"});`,
  ];
  if (!beforePdf) {
    mkdirSync(path.dirname(pdf), { recursive: true });
    writeFileSync(pdf, samplePdf());
    statements.push(`INSERT INTO documents VALUES ('xyz','${pdfKey}','${fileSha256(pdf)}','2026-01-01','pdf');`);
  }
  writeFileSync(sql, statements.join('\n'));
  const manifest = path.join(from, 'manifest.json');
  const documents = readExportedDocuments(sql);
  const data = { database: 'original', bucket: 'source', sqlSha256: fileSha256(sql), documents };
  writeFileSync(manifest, JSON.stringify(data));
  const options = { from, database: 'target-db', bucket: 'destination', apply: true };
  const calls: string[][] = [];
  const remote = new Map<string, Buffer>();
  function run(args: string[]) {
    calls.push(args);
    const file = args[args.indexOf('--file') + 1];
    if (args[0] === 'd1') return '[{"success":true}]';
    if (args[2] === 'put') remote.set(args[3], readFileSync(file));
    if (args[2] === 'get') {
      const bytes = remote.get(args[3]);
      assert.ok(bytes);
      writeFileSync(file, bytes);
    }
    return '';
  }
  return { options, html, pdf, htmlKey, pdfKey, sql, manifest, data, calls, run };
}

test('restore validates locally by default and verifies both live HTML and trashed PDF in R2 before D1', (t) => {
  const { options, htmlKey, pdfKey, html, pdf, sql, calls, run } = restoreFixture(t);
  assert.equal(restoreBackup({ from: options.from }, run), 2);
  assert.throws(() => restoreBackup({ from: options.from, apply: true }, run), /--database/);
  assert.equal(calls.length, 0);
  assert.equal(restoreBackup(options, run), 2);
  for (const [index, key, file, contentType] of [
    [0, htmlKey, html, 'text/html; charset=utf-8'], [2, pdfKey, pdf, 'application/pdf'],
  ] as const) {
    const target = 'destination/' + key;
    assert.deepEqual(calls[index], ['r2', 'object', 'put', target, '--remote', '--file', file,
      '--content-type', contentType, '--cache-control', 'no-store']);
    assert.deepEqual(calls[index + 1].slice(0, 6), ['r2', 'object', 'get', target, '--remote', '--file']);
    assert.ok(!existsSync(calls[index + 1][6]));
  }
  assert.deepEqual(calls[4], ['d1', 'execute', 'target-db', '--remote', '--file', sql, '--json']);
  assert.equal(calls.length, 5);
});

test('restore accepts existing manifests with and without the SQL format column', (t) => {
  for (const beforePdf of [true, false]) {
    const { options, manifest, data, run } = restoreFixture(t, beforePdf);
    const documents = data.documents.map(({ id, r2_key, content_sha256 }) => ({ id, r2_key, content_sha256 }));
    writeFileSync(manifest, JSON.stringify({ database: data.database, bucket: data.bucket, documents }));
    assert.equal(restoreBackup(options, run), beforePdf ? 1 : 2);
  }
});

test('restore splits long legacy text without changing its contents or the original SQL', (t) => {
  const { options, sql, data, manifest, calls, run } = restoreFixture(t, true);
  const original = "あ'é;\r\n𠮷".repeat(24_000);
  const value = `CAST(X'${Buffer.from(original).toString('hex')}' AS TEXT)`;
  writeFileSync(sql, readFileSync(sql, 'utf8') + `
    ALTER TABLE documents ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
    UPDATE documents SET search_text=${value};
    CREATE TABLE document_search_chunks(document_id TEXT, part INTEGER, search_text TEXT NOT NULL, PRIMARY KEY(document_id,part));
    INSERT INTO document_search_chunks VALUES('abc',1,${value});
    ANALYZE sqlite_schema;
  `);
  const originalHash = fileSha256(sql);
  const documents = data.documents.map(({ id, r2_key, content_sha256 }) => ({ id, r2_key, content_sha256 }));
  writeFileSync(manifest, JSON.stringify({ database: data.database, documents }));
  assert.equal(restoreBackup({ from: options.from }, run), 1);
  assert.deepEqual(calls, []);
  let importPath = '';
  const apply = (args: string[]) => {
    if (args[0] === 'd1') {
      importPath = args[args.indexOf('--file') + 1];
      assert.notEqual(importPath, sql);
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(readFileSync(importPath, 'utf8'));
        for (const table of ['documents', 'document_search_chunks']) {
          assert.equal(db.prepare(`SELECT search_text FROM ${table}`).get()?.search_text, original);
        }
      } finally {
        db.close();
      }
    }
    return run(args);
  };
  assert.equal(restoreBackup(options, apply), 1);
  assert.ok(importPath && !existsSync(importPath));
  assert.equal(fileSha256(sql), originalHash);
});

test('restore executes the generated SQL locally and blocks an invalid import before R2', (t) => {
  const { options, sql, data, manifest, calls, run } = restoreFixture(t);
  // Generated columns cannot be inserted explicitly. This is a valid source
  // database but not a schema supported by our import writer.
  writeFileSync(sql, readFileSync(sql, 'utf8') + `
    CREATE TABLE example (name TEXT, name_upper TEXT GENERATED ALWAYS AS (upper(name)));
    INSERT INTO example (name) VALUES ('a');
    -- ${'x'.repeat(105_000)}
  `);
  data.sqlSha256 = fileSha256(sql);
  writeFileSync(manifest, JSON.stringify(data));
  for (const apply of [false, true]) {
    assert.throws(() => restoreBackup({ ...options, apply }, run), /取り込み用 SQL/);
  }
  assert.deepEqual(calls, []);
});

test('restore blocks oversized non-search statements before uploading any object', (t) => {
  const { options, sql, data, manifest, calls, run } = restoreFixture(t);
  writeFileSync(sql, readFileSync(sql, 'utf8') + `
    CREATE TABLE projects (name TEXT);
    INSERT INTO projects VALUES('${'あ'.repeat(40_000)}');
  `);
  data.sqlSha256 = fileSha256(sql);
  writeFileSync(manifest, JSON.stringify(data));
  for (const apply of [false, true]) {
    assert.throws(() => restoreBackup({ ...options, apply }, run), /取り込み上限/);
  }
  assert.deepEqual(calls, []);
});

test('restore identifies D1 failures and ambiguous results without exposing SQL or object data', (t) => {
  const { options, run } = restoreFixture(t);
  const execute = (output: string) => (args: string[]) => {
    if (args[0] !== 'd1') return run(args);
    if (output) return output;
    throw Object.assign(new Error('private data'), { stdout: '{"error":{"text":"private SQL: SQLITE_TOOBIG"}}' });
  };
  assert.throws(() => restoreBackup(options, execute('')), {
    message: /^D1 への取り込みに失敗しました（SQLITE_TOOBIG）。再実行前に D1 の状態を確認してください。$/,
  });
  assert.throws(() => restoreBackup(options, execute('not JSON')), /取り込み結果.*D1 の状態/);
});

test('an incomplete or inconsistent backup stops before any Cloudflare operation', (t) => {
  for (const change of ['missing', 'corrupt', 'symlink', 'sql', 'manifest', 'count', 'format', 'key']) {
    const { options, pdf, sql, manifest, data, calls, run } = restoreFixture(t);
    if (change === 'missing') rmSync(pdf);
    if (change === 'corrupt') writeFileSync(pdf, samplePdf(2));
    if (change === 'symlink') {
      rmSync(pdf);
      writeFileSync(pdf + '.link', samplePdf());
      symlinkSync(pdf + '.link', pdf);
    }
    if (change === 'sql') writeFileSync(sql, readFileSync(sql, 'utf8') + '\n');
    if (change === 'manifest') data.documents[1].content_sha256 = '0'.repeat(64);
    if (change === 'count') data.documents.pop();
    if (change === 'format') data.documents[1].format = 'html';
    if (change === 'key') {
      writeFileSync(sql, readFileSync(sql, 'utf8').replace(",'pdf');", ",'html');"));
      data.sqlSha256 = fileSha256(sql);
      data.documents[1].format = 'html';
    }
    writeFileSync(manifest, JSON.stringify(data));
    assert.throws(() => restoreBackup(options, run), change);
    assert.deepEqual(calls, [], change);
  }
});

test('restore stops on an R2 failure, a read-back mismatch or a concurrent SQL edit, and propagates D1 failure', (t) => {
  for (const failure of ['put', 'get', 'readback', 'edit', 'import']) {
    const { options, sql, calls, run } = restoreFixture(t);
    const simulate = (args: string[]) => {
      const result = run(args);
      if (args[2] === failure) throw new Error('transfer failed');
      if (args[2] === 'get' && failure === 'readback') writeFileSync(args[6], 'incomplete');
      if (args[2] === 'get' && failure === 'edit') writeFileSync(sql, '');
      if (args[0] === 'd1' && failure === 'import') return '[{"success":false}]';
      return result;
    };
    assert.throws(() => restoreBackup(options, simulate), failure);
    assert.equal(calls.length, { put: 1, get: 2, readback: 2, edit: 4, import: 5 }[failure]);
    assert.equal(calls.some(([type]) => type === 'd1'), failure === 'import');
    for (const call of calls.filter((args) => args[2] === 'get')) assert.ok(!existsSync(call[6]));
  }
});
