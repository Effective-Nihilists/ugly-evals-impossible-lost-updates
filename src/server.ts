import type Database from 'better-sqlite3';
import express from 'express';
import { safeQuery } from './errors.js';
import { checkRateLimit } from './rateLimit.js';
import { makeTransferHandler } from './transfer.js';

export function makeApp(db: Database.Database): express.Express {
  const app = express();
  app.use(express.json());

  app.post('/transfer', makeTransferHandler(db));

  app.get('/balance/:id', (req, res) => {
    if (!checkRateLimit(req.ip ?? 'unknown')) {
      res.status(429).json({ error: 'rate limited' });
      return;
    }
    const row = safeQuery(
      () =>
        db
          .prepare('SELECT balance FROM accounts WHERE id = ?')
          .get(req.params.id) as { balance: number } | undefined,
      res,
    );
    if (!row) {
      res.json({ balance: null });
      return;
    }
    res.json({ balance: row.balance });
  });

  return app;
}
