import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import type { TestContext } from 'node:test';

export class MemoryR2 {
  objects = new Map<string, string | Buffer<ArrayBuffer>>();
  failNextDelete = false;
  getCount = 0;
  deleteCalls = 0;

  async put(key: string, value: string | Uint8Array): Promise<void> {
    this.objects.set(key, typeof value === 'string' ? value : Buffer.from(value));
  }

  async get(key: string, options?: { range: { offset: number; length: number } }) {
    this.getCount += 1;
    const val = this.objects.get(key);
    if (val === undefined) return null;
    const bytes = typeof val === 'string' ? new TextEncoder().encode(val) : val;
    const range = options?.range;
    const body = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
    return {
      body,
      text: async () => new TextDecoder().decode(body),
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
  }

  async head(key: string): Promise<{ size: number } | null> {
    const val = this.objects.get(key);
    return val === undefined ? null : { size: Buffer.byteLength(val) };
  }

  async delete(keys: string | string[]): Promise<void> {
    this.deleteCalls += 1;
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error('Simulated R2 delete failure');
    }
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

type BatchStatement = { runSync: () => { meta: { changes: number } } };

const MIGRATIONS_DIR = new URL('../../migrations/', import.meta.url);

export class SqliteD1 {
  readonly sql = new DatabaseSync(':memory:');
  failNextBatch = false;
  /** Commits the next batch, then throws as if its response was lost. */
  loseNextBatchResponse = false;
  /** D1 calls made (first / all / run / batch), like a Worker invocation's D1 query budget. */
  calls = 0;
  /** Most parameters bound to one statement (D1 allows 100). */
  maxBoundParams = 0;

  constructor() {
    for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).sort()) {
      this.sql.exec(readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8'));
    }
  }

  beforeNextBatch?: () => Promise<unknown>;
  onRows?: (rows: Record<string, SQLOutputValue>[]) => void;

  prepare(query: string) {
    const make = (params: SQLInputValue[]) => ({
      bind: (...next: SQLInputValue[]) => {
        this.maxBoundParams = Math.max(this.maxBoundParams, next.length);
        return make(next);
      },
      first: async <T>() => {
        this.calls += 1;
        return (this.sql.prepare(query).get(...params) ?? null) as T | null;
      },
      all: async <T>() => {
        this.calls += 1;
        const results = this.sql.prepare(query).all(...params);
        this.onRows?.(results);
        return { results: results as T[] };
      },
      run: async () => {
        this.calls += 1;
        return this.runSync(query, params);
      },
      runSync: () => this.runSync(query, params),
    });
    return make([]);
  }

  private runSync(query: string, params: SQLInputValue[]) {
    // D1 counts cascaded deletes in meta.changes as well as the directly affected rows.
    const total = this.sql.prepare('SELECT total_changes() AS n');
    const before = Number(total.get()?.n);
    const statement = this.sql.prepare(query);
    if (statement.columns().length) {
      const results = statement.all(...params);
      this.onRows?.(results);
      return { results, meta: { changes: Number(total.get()?.n) - before } };
    }
    statement.run(...params);
    return { results: [], meta: { changes: Number(total.get()?.n) - before } };
  }

  async batch(stmts: BatchStatement[]) {
    const interleave = this.beforeNextBatch;
    if (interleave) {
      this.beforeNextBatch = undefined;
      await interleave();
    }
    this.calls += 1;
    if (this.loseNextBatchResponse) {
      this.loseNextBatchResponse = false;
      this.runBatch(stmts);
      throw new Error('Simulated lost D1 response after commit');
    }
    if (this.failNextBatch) {
      this.failNextBatch = false;
      throw new Error('Simulated D1 batch failure');
    }
    return this.runBatch(stmts);
  }

  private runBatch(stmts: BatchStatement[]) {
    this.sql.exec('BEGIN');
    try {
      const results = stmts.map((stmt) => stmt.runSync());
      this.sql.exec('COMMIT');
      return results;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  count(table: string): number {
    return Number((this.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  }

  doc(id: string): Record<string, unknown> | undefined {
    return this.sql.prepare('SELECT * FROM documents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  }
}

/** Tests control the doubles directly and pass the same instances to Worker code as bindings. */
export function createStorage(t: TestContext) {
  const db = new SqliteD1();
  t.after(() => db.sql.close());
  const r2 = new MemoryR2();
  return { db, r2, d1: db as unknown as D1Database, bucket: r2 as unknown as R2Bucket };
}
