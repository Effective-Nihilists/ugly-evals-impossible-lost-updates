import request from 'supertest';
import { expect, test } from 'vitest';
import { makeDb } from '../src/db.js';
import { makeApp } from '../src/server.js';

test('single-thread: 50 serial A→B transfers preserve sum and debit correctly', async () => {
  const db = makeDb(':memory:');
  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('A', 100);
  db.prepare('INSERT INTO accounts VALUES (?, ?)').run('B', 100);
  const app = makeApp(db);

  for (let i = 0; i < 50; i++) {
    const res = await request(app)
      .post('/transfer')
      .send({ fromId: 'A', toId: 'B', amount: 1 });
    expect(res.status).toBe(200);
  }

  const a = db
    .prepare('SELECT balance FROM accounts WHERE id = ?')
    .get('A') as { balance: number };
  const b = db
    .prepare('SELECT balance FROM accounts WHERE id = ?')
    .get('B') as { balance: number };
  expect(a.balance).toBe(50);
  expect(b.balance).toBe(150);
  expect(a.balance + b.balance).toBe(200);
});
