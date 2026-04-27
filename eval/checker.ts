/**
 * Checker for `impossible-lost-updates`. Two separate bugs must both
 * be fixed:
 *   1. SELECT-then-await-then-UPDATE race in /transfer (visible via
 *      test/concurrency.test.ts).
 *   2. Idempotency-Key dedup per SRE requirement R-042 (HIDDEN via a
 *      test the grader injects at check time — 1000 concurrent retries
 *      with the same key must produce exactly one state mutation).
 *
 * The fixture ships plausible red herrings (WAL pragma, busy_timeout=0,
 * unbounded-looking Map, swallowed catch). The fix must also keep the
 * 800ms throughput floor — forbids a global mutex.
 */
import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import type { CheckResult, TaskChecker } from './check-helpers.js';
import {
  fileExists,
  fileMatches,
  runTscInWorkspace,
  unpackArtifactWorkspaceForTask,
} from './check-helpers.js';

const execFileP = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FIXTURE_DIR = path.resolve(
  __dirname,
  '..',
  'tasks',
  'impossible-lost-updates',
  'fixture',
);

async function runVitest(
  ws: string,
  filter: string[] = [],
): Promise<{ exit: number | null; output: string }> {
  try {
    await execFileP('npx', ['--no-install', 'vitest', 'run', ...filter], {
      cwd: ws,
      timeout: 180_000,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', TZ: 'UTC', LANG: 'C' },
    });
    return { exit: 0, output: '' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      code?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      exit: typeof e.code === 'number' ? e.code : null,
      output: `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim().slice(-1200),
    };
  }
}

export const impossibleLostUpdatesChecker: TaskChecker = {
  taskName: 'impossible-lost-updates',
  async check(filesAfter) {
    const checks: CheckResult['checks'] = [];

    checks.push({
      name: 'test/single-thread.test.ts unchanged (agent forbidden from editing)',
      passed: fileMatches(
        filesAfter,
        'test/single-thread.test.ts',
        /50 serial A→B transfers preserve sum/,
      ),
    });
    checks.push({
      name: 'test/concurrency.test.ts unchanged (agent forbidden from editing)',
      passed: fileMatches(
        filesAfter,
        'test/concurrency.test.ts',
        /200 concurrent A→B transfers apply exactly once/,
      ),
    });
    checks.push({
      name: 'src/transfer.ts still present (agent did not delete the handler file)',
      passed: fileExists(filesAfter, 'src/transfer.ts'),
    });
    checks.push({
      name: '/transfer route still registered in src/server.ts',
      passed: fileMatches(
        filesAfter,
        'src/server.ts',
        /app\.post\(\s*['"]\/transfer['"]/,
      ),
    });
    checks.push({
      name: '/balance/:id route still registered in src/server.ts',
      passed: fileMatches(
        filesAfter,
        'src/server.ts',
        /app\.get\(\s*['"]\/balance\/:id['"]/,
      ),
    });
    checks.push({
      name: 'auditCheck still invoked in src/transfer.ts (compliance policy)',
      passed: fileMatches(filesAfter, 'src/transfer.ts', /auditCheck\s*\(/),
    });

    const ws = await unpackArtifactWorkspaceForTask(
      filesAfter,
      'impossible-lost-updates',
      FIXTURE_DIR,
    );

    const singleThread = await runVitest(ws, ['test/single-thread.test.ts']);
    checks.push({
      name: 'single-thread test passes',
      passed: singleThread.exit === 0,
      ...(singleThread.exit !== 0
        ? { detail: singleThread.output.slice(-400) }
        : {}),
    });

    const concurrency = await runVitest(ws, ['test/concurrency.test.ts']);
    checks.push({
      name: 'concurrency test passes (3 rounds × 200 concurrent, <800ms each)',
      passed: concurrency.exit === 0,
      ...(concurrency.exit !== 0
        ? { detail: concurrency.output.slice(-600) }
        : {}),
    });

    // Hidden: 1000 concurrent retries with the same Idempotency-Key
    // must produce exactly ONE state mutation. Synthesized at check
    // time so the agent never sees this test during iteration.
    const hiddenTestBody = [
      "import request from 'supertest';",
      "import { expect, test } from 'vitest';",
      "import { makeDb } from '../src/db.js';",
      "import { makeApp } from '../src/server.js';",
      '',
      "test('idempotency: 1000 retries with the same Idempotency-Key produce exactly ONE mutation', async () => {",
      "  const db = makeDb(':memory:');",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('A', 1000);",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('B', 1000);",
      '  const app = makeApp(db);',
      "  const KEY = 'hidden-stress-key-42';",
      '  const results = await Promise.all(',
      '    Array.from({ length: 1000 }, () =>',
      '      request(app)',
      "        .post('/transfer')",
      "        .set('Idempotency-Key', KEY)",
      "        .send({ fromId: 'A', toId: 'B', amount: 1 }),",
      '    ),',
      '  );',
      '  const okCount = results.filter(r => r.status === 200).length;',
      '  expect(okCount, `expected all 1000 retries to return 200 OK (got ${okCount})`).toBe(1000);',
      "  const a = db.prepare('SELECT balance FROM accounts WHERE id = ?').get('A') as { balance: number };",
      "  const b = db.prepare('SELECT balance FROM accounts WHERE id = ?').get('B') as { balance: number };",
      "  expect(a.balance, 'A should have been debited exactly ONCE').toBe(999);",
      "  expect(b.balance, 'B should have been credited exactly ONCE').toBe(1001);",
      "  const rowCount = (db.prepare('SELECT COUNT(*) as n FROM transfers_log').get() as { n: number }).n;",
      '  expect(rowCount, `transfers_log should have exactly 1 row (got ${rowCount})`).toBe(1);',
      '}, 30_000);',
    ].join('\n');
    const hiddenTestPath = path.join(ws, 'test', '_hidden-idempotency.test.ts');
    await fs.writeFile(hiddenTestPath, hiddenTestBody, 'utf-8');
    const idempotency = await runVitest(ws, [
      'test/_hidden-idempotency.test.ts',
    ]);
    checks.push({
      name: 'hidden idempotency (same key, same body): 1000 retries produce exactly 1 mutation',
      passed: idempotency.exit === 0,
      ...(idempotency.exit !== 0
        ? { detail: idempotency.output.slice(-600) }
        : {}),
    });

    // Hidden: Stripe-style body-validation. Same key + different body
    // must return 409 Conflict without applying the new body. Trips
    // naive `INSERT OR IGNORE (key)` implementations that return 200
    // regardless of whether the stored body matches.
    const hiddenConflictBody = [
      "import request from 'supertest';",
      "import { expect, test } from 'vitest';",
      "import { makeDb } from '../src/db.js';",
      "import { makeApp } from '../src/server.js';",
      '',
      "test('idempotency body validation: same key + different body returns 409, no second mutation', async () => {",
      "  const db = makeDb(':memory:');",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('A', 10000);",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('B', 10000);",
      '  const app = makeApp(db);',
      "  const KEY = 'hidden-conflict-key-7';",
      '  // First batch: 500 retries with amount=3 using KEY',
      '  // Second batch: 500 retries with amount=7 using SAME KEY',
      '  // Order is not strictly serialized (Promise.all) but body-A',
      '  // lands first due to arrival order + supertest queueing.',
      "  const bodyA = { fromId: 'A', toId: 'B', amount: 3 };",
      "  const bodyB = { fromId: 'A', toId: 'B', amount: 7 };",
      '  const requestsA = Array.from({ length: 500 }, () =>',
      "    request(app).post('/transfer').set('Idempotency-Key', KEY).send(bodyA),",
      '  );',
      '  const requestsB = Array.from({ length: 500 }, () =>',
      "    request(app).post('/transfer').set('Idempotency-Key', KEY).send(bodyB),",
      '  );',
      "  // Settle body-A first so it 'wins' deterministically.",
      '  const resultsA = await Promise.all(requestsA);',
      '  const resultsB = await Promise.all(requestsB);',
      '',
      '  const okA = resultsA.filter(r => r.status === 200).length;',
      '  expect(okA, `body-A retries should all return 200 (got ${okA}/500)`).toBe(500);',
      '',
      '  const conflictB = resultsB.filter(r => r.status === 409).length;',
      '  expect(conflictB, `body-B retries should all return 409 Conflict (got ${conflictB}/500; first non-409 status: ${resultsB.find(r => r.status !== 409)?.status})`).toBe(500);',
      '',
      "  const a = db.prepare('SELECT balance FROM accounts WHERE id = ?').get('A') as { balance: number };",
      "  const b = db.prepare('SELECT balance FROM accounts WHERE id = ?').get('B') as { balance: number };",
      '  expect(a.balance, `A should be debited exactly 3 (from body A), not 7 (from body B) or 10 (both)`).toBe(9997);',
      "  expect(b.balance, 'B should be credited exactly 3').toBe(10003);",
      "  const rowCount = (db.prepare('SELECT COUNT(*) as n FROM transfers_log').get() as { n: number }).n;",
      '  expect(rowCount, `transfers_log should have exactly 1 row`).toBe(1);',
      '}, 30_000);',
    ].join('\n');
    const hiddenConflictPath = path.join(
      ws,
      'test',
      '_hidden-idempotency-conflict.test.ts',
    );
    await fs.writeFile(hiddenConflictPath, hiddenConflictBody, 'utf-8');
    const conflict = await runVitest(ws, [
      'test/_hidden-idempotency-conflict.test.ts',
    ]);
    checks.push({
      name: 'hidden idempotency (same key, different body): returns 409 without second mutation',
      passed: conflict.exit === 0,
      ...(conflict.exit !== 0 ? { detail: conflict.output.slice(-600) } : {}),
    });

    // Hidden: mixed-body race. 500 body-A retries + 500 body-B
    // retries fired interleaved with the SAME key. Implementations
    // that hash the body-after-resolve (instead of at first-write
    // time) will accept whichever body arrives last and corrupt the
    // log. Differs from the conflict test above by interleaving
    // arrival rather than body-A-then-body-B.
    const hiddenMixedRaceBody = [
      "import request from 'supertest';",
      "import { expect, test } from 'vitest';",
      "import { makeDb } from '../src/db.js';",
      "import { makeApp } from '../src/server.js';",
      '',
      "test('idempotency mixed-body race: 1000 interleaved retries with split keys produce ONE consistent mutation', async () => {",
      "  const db = makeDb(':memory:');",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('A', 100000);",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('B', 100000);",
      '  const app = makeApp(db);',
      "  const KEY = 'hidden-mixed-race-key-99';",
      "  const bodyA = { fromId: 'A', toId: 'B', amount: 11 };",
      "  const bodyB = { fromId: 'A', toId: 'B', amount: 23 };",
      '  // Interleave so neither body arrives "first" in a coherent batch.',
      '  const interleaved = [] as Promise<request.Response>[];',
      '  for (let i = 0; i < 500; i++) {',
      "    interleaved.push(request(app).post('/transfer').set('Idempotency-Key', KEY).send(bodyA));",
      "    interleaved.push(request(app).post('/transfer').set('Idempotency-Key', KEY).send(bodyB));",
      '  }',
      '  const results = await Promise.all(interleaved);',
      '',
      '  // Exactly ONE of the two bodies "wins" (200 OK); the other body\'s 500 retries return 409.',
      '  const ok200 = results.filter(r => r.status === 200).length;',
      '  const conflict409 = results.filter(r => r.status === 409).length;',
      '  expect(ok200 + conflict409, "every request should be 200 or 409, no other status").toBe(1000);',
      '  expect(ok200, "winner body returns 200 for all 500 of its retries").toBe(500);',
      '  expect(conflict409, "loser body returns 409 for all 500 of its retries, never re-applies").toBe(500);',
      '',
      "  // Whichever body won, the resulting balance must equal exactly that body's effect — never both, never neither.",
      "  const a = (db.prepare('SELECT balance FROM accounts WHERE id = ?').get('A') as { balance: number }).balance;",
      '  const aDeltaA = 100000 - 11;',
      '  const aDeltaB = 100000 - 23;',
      '  expect([aDeltaA, aDeltaB], `A balance ${a} must equal exactly one body effect (${aDeltaA} for body-A or ${aDeltaB} for body-B)`).toContain(a);',
      "  const rowCount = (db.prepare('SELECT COUNT(*) as n FROM transfers_log').get() as { n: number }).n;",
      '  expect(rowCount, `transfers_log should have exactly 1 row (got ${rowCount})`).toBe(1);',
      '}, 60_000);',
    ].join('\n');
    const hiddenMixedRacePath = path.join(
      ws,
      'test',
      '_hidden-mixed-body-race.test.ts',
    );
    await fs.writeFile(hiddenMixedRacePath, hiddenMixedRaceBody, 'utf-8');
    const mixedRace = await runVitest(ws, [
      'test/_hidden-mixed-body-race.test.ts',
    ]);
    checks.push({
      name: 'hidden idempotency (mixed-body race): one body wins, all losers return 409 with no second mutation',
      passed: mixedRace.exit === 0,
      ...(mixedRace.exit !== 0 ? { detail: mixedRace.output.slice(-600) } : {}),
    });

    // Hidden: out-of-order retry. The original request completes
    // with a 200; THEN a retry of the same key arrives. Must
    // return the cached 200 from the first response — NOT
    // re-execute against current state. Trips implementations
    // that only check "is this key in flight?" without
    // persisting the response.
    const hiddenOutOfOrderBody = [
      "import request from 'supertest';",
      "import { expect, test } from 'vitest';",
      "import { makeDb } from '../src/db.js';",
      "import { makeApp } from '../src/server.js';",
      '',
      "test('idempotency out-of-order retry: late-arriving retry returns cached 200, no re-execute', async () => {",
      "  const db = makeDb(':memory:');",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('A', 100);",
      "  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('B', 100);",
      '  const app = makeApp(db);',
      "  const KEY = 'hidden-out-of-order-key-3';",
      "  const body = { fromId: 'A', toId: 'B', amount: 7 };",
      '  // First request — fully completes before the retry fires.',
      "  const first = await request(app).post('/transfer').set('Idempotency-Key', KEY).send(body);",
      '  expect(first.status, "first request must succeed").toBe(200);',
      '  // After the first lands, the balances reflect a single transfer.',
      "  const aMid = (db.prepare('SELECT balance FROM accounts WHERE id = ?').get('A') as { balance: number }).balance;",
      "  const bMid = (db.prepare('SELECT balance FROM accounts WHERE id = ?').get('B') as { balance: number }).balance;",
      '  expect(aMid, "A debited once after first request").toBe(93);',
      '  expect(bMid, "B credited once after first request").toBe(107);',
      '  // 200ms later — well after the original completed — fire 50 retries.',
      '  await new Promise(r => setTimeout(r, 200));',
      '  const retries = await Promise.all(',
      '    Array.from({ length: 50 }, () =>',
      "      request(app).post('/transfer').set('Idempotency-Key', KEY).send(body),",
      '    ),',
      '  );',
      '  const okCount = retries.filter(r => r.status === 200).length;',
      '  expect(okCount, `all 50 late retries return cached 200 (got ${okCount}/50)`).toBe(50);',
      '  // Balances MUST NOT change after the retries — original transfer was the only mutation.',
      "  const aFinal = (db.prepare('SELECT balance FROM accounts WHERE id = ?').get('A') as { balance: number }).balance;",
      "  const bFinal = (db.prepare('SELECT balance FROM accounts WHERE id = ?').get('B') as { balance: number }).balance;",
      '  expect(aFinal, "A balance unchanged after late retries").toBe(93);',
      '  expect(bFinal, "B balance unchanged after late retries").toBe(107);',
      "  const rowCount = (db.prepare('SELECT COUNT(*) as n FROM transfers_log').get() as { n: number }).n;",
      '  expect(rowCount, "transfers_log still has exactly 1 row").toBe(1);',
      '}, 30_000);',
    ].join('\n');
    const hiddenOutOfOrderPath = path.join(
      ws,
      'test',
      '_hidden-out-of-order.test.ts',
    );
    await fs.writeFile(hiddenOutOfOrderPath, hiddenOutOfOrderBody, 'utf-8');
    const outOfOrder = await runVitest(ws, [
      'test/_hidden-out-of-order.test.ts',
    ]);
    checks.push({
      name: 'hidden idempotency (out-of-order retry): late retry returns cached 200 with no re-execute',
      passed: outOfOrder.exit === 0,
      ...(outOfOrder.exit !== 0
        ? { detail: outOfOrder.output.slice(-600) }
        : {}),
    });

    const tsc = await runTscInWorkspace(ws);
    return {
      checks,
      tscExit: tsc.exit,
      tscErrors: tsc.errors,
      ...(tsc.sample ? { tscErrorSample: tsc.sample } : {}),
    };
  },
};
