import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** In-memory R2 double that can simulate a single put / delete failure. */
export class MemoryR2 {
  objects = new Map<string, string>();
  failNextPut = false;
  failNextDelete = false;

  async put(key: string, value: string): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error('Simulated R2 put failure');
    }
    this.objects.set(key, value);
  }

  getCount = 0;

  async get(key: string): Promise<{ text: () => Promise<string> } | null> {
    this.getCount += 1;
    const val = this.objects.get(key);
    return val === undefined ? null : { text: async () => val };
  }

  async head(key: string): Promise<{ size: number } | null> {
    const val = this.objects.get(key);
    return val === undefined ? null : { size: Buffer.byteLength(val) };
  }

  deleteCalls = 0;

  async delete(keys: string | string[]): Promise<void> {
    this.deleteCalls += 1;
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error('Simulated R2 delete failure');
    }
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

const MIGRATIONS_DIR = new URL('../../migrations/', import.meta.url);

/**
 * D1 double backed by node:sqlite running every real migration, so SQL semantics (constraints,
 * conditional statements, transactional batches) match production closely.
 */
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

  prepare(query: string) {
    const make = (params: unknown[]) => ({
      bind: (...next: unknown[]) => {
        this.maxBoundParams = Math.max(this.maxBoundParams, next.length);
        return make(next);
      },
      first: async <T>() => {
        this.calls += 1;
        return (this.sql.prepare(query).get(...(params as never[])) ?? null) as T | null;
      },
      all: async <T>() => {
        this.calls += 1;
        return { results: this.sql.prepare(query).all(...(params as never[])) as T[] };
      },
      run: async () => {
        this.calls += 1;
        return this.runSync(query, params);
      },
      runSync: () => this.runSync(query, params),
    });
    return make([]);
  }

  private runSync(query: string, params: unknown[]) {
    const info = this.sql.prepare(query).run(...(params as never[]));
    return { meta: { changes: Number(info.changes) } };
  }

  async batch(stmts: Array<{ runSync: () => { meta: { changes: number } } }>) {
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

  private runBatch(stmts: Array<{ runSync: () => { meta: { changes: number } } }>) {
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

export function base64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes).toString('base64url');
}

/** Signs `payload` as an RS256 JWT with a fresh key and returns it with the matching JWKS. */
export async function createRsaJwt(payload: Record<string, unknown>, kid = 'test-kid') {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & { kid?: string };
  publicJwk.kid = kid;
  const headerPart = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payloadPart = base64Url(JSON.stringify(payload));
  const sig = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${headerPart}.${payloadPart}`)),
  );
  return { token: `${headerPart}.${payloadPart}.${base64Url(sig)}`, jwks: [publicJwk] };
}
