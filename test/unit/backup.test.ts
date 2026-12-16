import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileSha256, readExportedDocuments, safeObjectPath } from '../../scripts/backup.mjs';
import { sha256Hex } from '../../src/shared/html.js';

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
