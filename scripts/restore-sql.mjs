import { closeSync, openSync, writeFileSync } from 'node:fs';

// D1 applies the per-statement byte limit to file imports too.
export const MAX_SQL_BYTES = 100_000;

const identifier = name => `"${name.replaceAll('"', '""')}"`;

function literal(value) {
  if (value === null) return 'NULL';
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  if (typeof value !== 'string') return String(value);
  if (/[\r\n\0]/.test(value)) return `CAST(X'${Buffer.from(value).toString('hex')}' AS TEXT)`;
  return `'${value.replaceAll("'", "''")}'`;
}

function writeRow(emit, name, row) {
  const table = identifier(name);
  const insert = () => `INSERT INTO ${table} VALUES(${Object.values(row).map(literal).join(',')})`;
  const sql = insert();
  if (Buffer.byteLength(sql) + 2 <= MAX_SQL_BYTES) return emit(sql);

  // A single search column can exceed the limit. Keep all metadata and
  // NULLs in the INSERT, then append text to the exact row in small pieces.
  const where = name === 'documents' ? `id=${literal(row.id)}`
    : name === 'document_search_chunks' ? `document_id=${literal(row.document_id)} AND part=${literal(row.part)}`
    : null;
  if (!where) throw new Error('検索用テーブル以外に D1 の取り込み上限を超える行があります。');
  const parts = [];
  for (const column of ['search_text', 'search_lower', 'search_meta']) {
    if (typeof row[column] !== 'string') continue;
    parts.push([column, row[column]]);
    row[column] = '';
  }
  emit(insert());
  for (const [column, text] of parts) {
    // At most 4 UTF-8 bytes per code point, doubled for hex-encoded control characters.
    for (const [part] of text.matchAll(/[\s\S]{1,12000}/gu)) {
      emit(`UPDATE ${table} SET ${column}=${column}||${literal(part)} WHERE ${where}`);
    }
  }
}

/** Let SQLite interpret the original dump, including old schemas and quoted or multiline text.
 * Emit schema, rows and indexes separately so updates run before indexes and triggers exist. */
export function writeD1Import(db, file) {
  const fd = openSync(file, 'wx', 0o600);
  function emit(sql) {
    const statement = sql + ';\n';
    if (Buffer.byteLength(statement) > MAX_SQL_BYTES) {
      throw new Error('D1 の取り込み上限を超える SQL 文があります。');
    }
    writeFileSync(fd, statement);
  }
  try {
    // SQLite owns sqlite_stat* and the other reserved tables. Query planner
    // statistics are derived data and cannot be recreated with CREATE TABLE.
    const schema = db.prepare(`
      SELECT type, name, sql FROM sqlite_schema
      WHERE sql IS NOT NULL AND (name NOT GLOB 'sqlite_*' OR name = 'sqlite_sequence')
      ORDER BY rowid
    `).all();
    const tables = schema.filter(item => item.type === 'table' && item.name !== 'sqlite_sequence');
    emit('PRAGMA defer_foreign_keys=TRUE');
    for (const table of tables) emit(table.sql);
    // AUTOINCREMENT creates sqlite_sequence implicitly. Restore its high-water mark last.
    const sequence = schema.find(item => item.name === 'sqlite_sequence');
    if (sequence) tables.push(sequence);
    for (const { name } of tables) {
      if (name === 'sqlite_sequence') emit('DELETE FROM sqlite_sequence');
      const rows = db.prepare(`SELECT * FROM ${identifier(name)}`);
      rows.setReadBigInts(true);
      for (const row of rows.iterate()) writeRow(emit, name, row);
    }
    for (const item of schema) if (item.type !== 'table') emit(item.sql);
  } finally {
    closeSync(fd);
  }
}
