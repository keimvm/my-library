#!/usr/bin/env node
/** Verify a trusted local export. Only --apply with explicit targets may write to Cloudflare. */
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { fileSha256, readExportedDocuments, safeObjectPath, wrangler } from './backup.mjs';
import { MAX_SQL_BYTES, writeD1Import } from './restore-sql.mjs';

const resourceName = (name) => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name);

function localFile(dir, key) {
  const file = safeObjectPath(dir, key);
  if (realpathSync(file) !== file || !statSync(file).isFile()) {
    throw new Error('バックアップには通常のファイルだけを使用してください。');
  }
  return file;
}

function verifyBackup(dir, temp) {
  const manifest = JSON.parse(readFileSync(localFile(dir, 'manifest.json'), 'utf8'));
  if (!resourceName(manifest?.database) || !Array.isArray(manifest.documents)
      || manifest.documents.some((doc) => typeof doc?.id !== 'string')) {
    throw new Error('バックアップの manifest.json が正しくありません。');
  }
  const sqlFile = localFile(dir, `${manifest.database}.sql`);
  const sqlSha256 = fileSha256(sqlFile);
  // Older backups have per-document hashes but no SQL hash or format in the manifest.
  if (manifest.sqlSha256 !== undefined && manifest.sqlSha256 !== sqlSha256) {
    throw new Error('SQL ファイルの SHA-256 が一致しません。');
  }
  // Small dumps already fit. Build and check the import for larger dumps even
  // in verification-only mode, before any objects are written to R2.
  const importFile = statSync(sqlFile).size > MAX_SQL_BYTES ? path.join(temp, 'import.sql') : sqlFile;
  const rows = readExportedDocuments(sqlFile, db => {
    if (importFile !== sqlFile) writeD1Import(db, importFile);
  });
  if (importFile !== sqlFile) {
    let imported;
    try {
      imported = readExportedDocuments(importFile);
    } catch (error) {
      throw new Error('取り込み用 SQL をローカルで実行できませんでした。復旧を中止します。', { cause: error });
    }
    if (!isDeepStrictEqual(imported, rows)) throw new Error('取り込み用 SQL と元の資料一覧が一致しません。');
  }
  const expected = new Map(manifest.documents.map((doc) => [doc.id, doc]));
  if (rows.length !== manifest.documents.length || expected.size !== rows.length) {
    throw new Error('SQL と manifest.json の資料件数が一致しません。');
  }
  const objects = rows.map(({ id, r2_key: key, content_sha256: hash, format = 'html' }) => {
    const doc = expected.get(id);
    if (!doc || doc.r2_key !== key || doc.content_sha256 !== hash
        || (doc.format !== undefined && doc.format !== format)) {
      throw new Error('SQL と manifest.json の資料情報が一致しません。');
    }
    const match = /^docs\/([a-zA-Z0-9_-]+)\/v[1-9]\d*-[a-zA-Z0-9_-]+\.(html|pdf)$/.exec(key);
    if (!match || match[1] !== id || match[2] !== format) {
      throw new Error('R2 キーと資料の ID・形式が一致しません。');
    }
    const file = localFile(dir, `r2-objects/${key}`);
    if (fileSha256(file) !== hash) throw new Error(`${id} の原本の SHA-256 が一致しません。`);
    const type = format === 'pdf' ? 'application/pdf' : 'text/html; charset=utf-8';
    return { file, key, hash, type };
  });
  return { sqlFile, sqlSha256, importFile, objects };
}

function importD1(run, database, file) {
  let output;
  try {
    output = run(['d1', 'execute', database, '--remote', '--file', file, '--json'], { capture: true });
  } catch (error) {
    // Wrangler may include private SQL in the diagnostic. Expose only the SQLite error code.
    const code = String(error.stdout ?? '').match(/\bSQLITE_[A-Z0-9_]+\b/)?.[0];
    throw new Error(`D1 への取り込みに失敗しました${code ? `（${code}）` : ''}。再実行前に D1 の状態を確認してください。`);
  }
  const unknown = 'D1 の取り込み結果を確認できませんでした。再実行前に D1 の状態を確認してください。';
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw new Error(unknown);
  }
  if (!Array.isArray(result) || !result.length || !result.every((query) => query?.success === true)) {
    throw new Error(unknown);
  }
}

export function restoreBackup({ from, apply = false, database = '', bucket = '' }, run = wrangler) {
  if (!from) throw new Error('--from でバックアップのディレクトリを指定してください。');
  if (apply && (!resourceName(database) || !resourceName(bucket))) {
    throw new Error('--apply には復旧先の --database と --bucket が必要です。');
  }
  const temp = mkdtempSync(path.join(tmpdir(), 'my-library-restore-'));
  try {
    const { sqlFile, sqlSha256, importFile, objects } = verifyBackup(realpathSync(from), temp);
    if (!apply) return objects.length;

    const downloaded = path.join(temp, 'download');
    for (const { file, key, hash, type } of objects) {
      const target = `${bucket}/${key}`;
      run(['r2', 'object', 'put', target, '--remote', '--file', file, '--content-type', type, '--cache-control', 'no-store']);
      run(['r2', 'object', 'get', target, '--remote', '--file', downloaded]);
      if (fileSha256(downloaded) !== hash) throw new Error('R2 から再取得した原本の SHA-256 が一致しません。');
      rmSync(downloaded);
    }
    if (fileSha256(sqlFile) !== sqlSha256) throw new Error('復旧中に SQL ファイルが変更されました。');
    importD1(run, database, importFile);
    return objects.length;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  try {
    const { values } = parseArgs({ options: {
      from: { type: 'string' }, apply: { type: 'boolean' }, database: { type: 'string' }, bucket: { type: 'string' },
    } });
    const count = restoreBackup(values);
    console.log(values.apply
      ? `R2 の原本 ${count} 件を照合し、D1 を復元しました。`
      : `SQL と原本 ${count} 件を検証しました。Cloudflare への接続は行っていません。`);
  } catch (error) {
    if (error.code?.startsWith('ERR_PARSE_ARGS')) console.error('引数を確認してください。手順は README の「復旧」にあります。');
    else if (error.code === 'ENOENT') console.error('必要なファイルがありません。バックアップと実行環境を確認してください。');
    else if (error instanceof SyntaxError || error.code === 'ERR_SQLITE_ERROR') console.error('SQL または JSON の内容を確認してください。');
    else if (error.status !== undefined) console.error('Wrangler の処理に失敗したため、復旧を中止しました。');
    else console.error(error.message);
    process.exitCode = 1;
  }
}
