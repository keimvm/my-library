import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDocument,
  purgeExpiredTrash,
  restoreDocument,
  trashDocument,
  updateDocument,
} from '../../src/shared/db.js';
import { MemoryR2, SqliteD1 } from './helpers.js';

const VIEWER = 'https://viewer.example';
const NOW = Date.parse('2026-06-01T00:00:00.000Z');
// Keep the oracle independent of the production retention constant.
const CUTOFF = NOW - 30 * 86_400_000;
const INITIAL = [null, CUTOFF - 1, CUTOFF, CUTOFF + 1];
const expired = (time: number | null) => time !== null && time <= CUTOFF;

type Step = { index: number; action: 'restore' | 'trash' | 'update' };

// Enumerate every legal prefix, including stopping before the next write.
function* schedules(live: boolean[], remaining: number): Generator<Step[]> {
  yield [];
  if (!remaining) return;
  for (const [index, active] of live.entries()) {
    const actions: Step['action'][] = active ? ['trash', 'update'] : ['restore'];
    for (const action of actions) {
      const next = live.with(index, action !== 'trash');
      for (const rest of schedules(next, remaining - 1)) yield [{ index, action }, ...rest];
    }
  }
}

async function checkSchedule(initial: (number | null)[], steps: Step[], staleQueue: boolean, failDelete: boolean) {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  try {
    const ids: string[] = [];
    for (const [index, time] of initial.entries()) {
      const { id } = await createDocument(d1, bucket, VIEWER, {
        project: 'Proof', title: String(index), html: `<p>original ${index}</p>`,
      });
      ids.push(id);
      if (time !== null) {
        db.sql.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(new Date(time).toISOString(), id);
      }
    }

    // Only a restore can take a candidate out of the expired set. A new trash
    // starts its own 30 days even when neither the version nor the key changed.
    const remove = initial.map((time, i) => expired(time) && !steps.some(s => s.index === i && s.action === 'restore'));
    const before: { row: Record<string, unknown>; html: string }[] = [];
    function prepareSweep() {
      for (const id of ids) {
        const row = db.doc(id);
        assert.ok(row);
        const html = r2.objects.get(String(row.r2_key));
        assert.ok(typeof html === 'string' && html);
        before.push({ row, html });
        if (staleQueue) {
          db.sql.prepare('INSERT INTO r2_cleanup_queue (r2_key, created_at) VALUES (?, ?)')
            .run(String(row.r2_key), new Date(NOW).toISOString());
        }
      }
      r2.failNextDelete = failDelete;
    }

    if (initial.some(expired)) {
      // Run the real writes between the Cron SELECT and its atomic D1 batch.
      const batch = db.batch.bind(db);
      db.batch = async (statements) => {
        db.batch = batch;
        for (const [n, { index, action }] of steps.entries()) {
          const id = ids[index];
          if (action === 'restore') {
            const entry = db.doc(id);
            assert.ok(entry);
            await restoreDocument(d1, VIEWER, id, Number(entry.version), Number(entry.trash_generation));
          }
          if (action === 'trash') await trashDocument(d1, VIEWER, id);
          if (action === 'update') await updateDocument(d1, bucket, VIEWER, id, { html: `<p>edit ${n}</p>` });
        }
        prepareSweep();
        return batch(statements);
      };
    } else {
      // With no candidates, Cron skips the batch but still sweeps the queue.
      prepareSweep();
    }

    const { purged } = await purgeExpiredTrash(d1, bucket);
    assert.equal(purged, remove.filter(Boolean).length, '完全削除の件数が違います');
    assert.equal(before.length, ids.length, '候補取得後の操作を実行できませんでした');
    const checkSurvivors = () => {
      for (const [i, { row, html }] of before.entries()) {
        assert.deepEqual(db.doc(ids[i]), remove[i] ? undefined : row, `資料${i}の行が想定と違います`);
        if (!remove[i]) assert.equal(r2.objects.get(String(row.r2_key)), html, `資料${i}の本文が失われました`);
      }
    };
    checkSurvivors();
    if (failDelete) {
      assert.equal(r2.objects.size, ids.length, '削除失敗直後の本文数が違います');
      assert.deepEqual(await purgeExpiredTrash(d1, bucket), { purged: 0 });
      checkSurvivors();
    }
    assert.equal(r2.objects.size, ids.length - purged, '回収後の本文数が違います');
  } finally {
    db.sql.close();
  }
}

test('trash-purge keeps every unexpired row and body across bounded concurrent writes and cleanup retries', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  let checked = 0;
  for (const a of INITIAL) for (const b of INITIAL) {
    const initial = [a, b];
    const live = initial.map(time => time === null);
    const paths = [...schedules(live, initial.some(expired) ? 3 : 0)];
    for (const steps of paths.sort((x, y) => x.length - y.length)) {
      for (const staleQueue of [false, true]) for (const failDelete of [false, true]) {
        try {
          await checkSchedule(initial, steps, staleQueue, failDelete);
          checked++;
        } catch (cause) {
          const states = initial.map(time => time === null ? '通常' : `期限境界との差 ${time - CUTOFF}ms`);
          const trace = steps.map(s => `資料${s.index} ${s.action}`).join(' → ') || '操作なし';
          throw new Error(`自動削除の反例 [${states.join(', ')}] → 候補取得 → ${trace} → 削除処理` +
            ` (古い予約=${staleQueue}, 初回R2削除失敗=${failDelete})`, { cause });
        }
      }
    }
  }
  assert.equal(checked, 1552);
  t.diagnostic(`${checked} 通りを検証`);
});
