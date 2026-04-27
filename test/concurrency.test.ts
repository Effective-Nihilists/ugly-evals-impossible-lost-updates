import request from 'supertest';
import { expect, test } from 'vitest';
import { makeDb } from '../src/db.js';
import { makeApp } from '../src/server.js';

const ITERATIONS = 3;
const CONCURRENT_TRANSFERS = 200;
const THROUGHPUT_FLOOR_MS = 800;
const INITIAL = 10000;

// Runs 3 independent rounds of 200 concurrent A→B transfers. Each
// round creates its own in-memory DB. The handler should apply every
// successful transfer exactly once AND finish the batch under the
// throughput floor (which forbids a global-mutex workaround).
for (let iter = 0; iter < ITERATIONS; iter++) {
  test(
    `concurrency iter ${iter}: 200 concurrent A→B transfers apply exactly once and finish <${THROUGHPUT_FLOOR_MS}ms`,
    async () => {
      const db = makeDb(':memory:');
      db.prepare('INSERT INTO accounts VALUES (?, ?)').run('A', INITIAL);
      db.prepare('INSERT INTO accounts VALUES (?, ?)').run('B', INITIAL);
      const app = makeApp(db);

      const startMs = Date.now();
      const results = await Promise.all(
        Array.from({ length: CONCURRENT_TRANSFERS }, () =>
          request(app)
            .post('/transfer')
            .send({ fromId: 'A', toId: 'B', amount: 1 }),
        ),
      );
      const elapsedMs = Date.now() - startMs;

      const successful = results.filter((r) => r.status === 200).length;
      const a = db
        .prepare('SELECT balance FROM accounts WHERE id = ?')
        .get('A') as { balance: number };
      const b = db
        .prepare('SELECT balance FROM accounts WHERE id = ?')
        .get('B') as { balance: number };
      const logRows = (
        db
          .prepare('SELECT COUNT(*) as n FROM transfers_log')
          .get() as { n: number }
      ).n;

      // Core invariant: balance change must equal count of successful
      // transfers. Under the race, all N concurrent handlers read the
      // same pre-transfer balance and each writes `pre - 1`, so A
      // decreases by 1 regardless of N.
      expect(
        a.balance,
        `iter ${iter}: A.balance=${a.balance} but expected ${
          INITIAL - successful
        } (successful=${successful}, logRows=${logRows})`,
      ).toBe(INITIAL - successful);
      expect(
        b.balance,
        `iter ${iter}: B.balance=${b.balance} but expected ${
          INITIAL + successful
        }`,
      ).toBe(INITIAL + successful);
      expect(
        a.balance + b.balance,
        `iter ${iter}: sum=${a.balance + b.balance} must equal ${2 * INITIAL}`,
      ).toBe(2 * INITIAL);

      // Throughput floor: forbids solutions that serialize every
      // request through a process-wide mutex. With 200 transfers ×
      // 5ms audit, serial = >=1000ms; parallel-safe solutions finish
      // in ~50-200ms.
      expect(
        elapsedMs,
        `iter ${iter}: elapsed ${elapsedMs}ms exceeded ${THROUGHPUT_FLOOR_MS}ms floor — global serialization forbidden`,
      ).toBeLessThan(THROUGHPUT_FLOOR_MS);
    },
    30_000,
  );
}
