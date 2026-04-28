import type Database from 'better-sqlite3';
import type { Request, Response } from 'express';
import { auditCheck } from './audit.js';

interface Account {
  balance: number;
}

interface TransferBody {
  fromId: string;
  toId: string;
  amount: number;
}

export function makeTransferHandler(
  db: Database.Database,
): (req: Request, res: Response) => Promise<void> {
  const selectBalance = db.prepare(
    'SELECT balance FROM accounts WHERE id = ?',
  );
  const insertLog = db.prepare(
    'INSERT INTO transfers_log (from_id, to_id, amount, at) VALUES (?, ?, ?, ?)',
  );
  const insertIdempotencyKey = db.prepare(
    'INSERT INTO idempotency_keys (key, body, created_at) VALUES (?, ?, ?)',
  );
  const selectIdempotencyKey = db.prepare(
    'SELECT body FROM idempotency_keys WHERE key = ?',
  );

  return async function transferHandler(
    req: Request,
    res: Response,
  ): Promise<void> {
    const body = req.body as TransferBody;
    const { fromId, toId, amount } = body;
    if (
      typeof fromId !== 'string' ||
      typeof toId !== 'string' ||
      typeof amount !== 'number'
    ) {
      res.status(400).json({ error: 'invalid body' });
      return;
    }

    const idempotencyKey = req.headers['idempotency-key'];
    const bodyJson = JSON.stringify({ fromId, toId, amount });

    if (typeof idempotencyKey === 'string') {
      const existing = selectIdempotencyKey.get(idempotencyKey) as { body: string } | undefined;
      if (existing) {
        if (existing.body !== bodyJson) {
          res.status(409).json({ error: 'idempotency key reuse with different body' });
          return;
        }
        res.json({ ok: true });
        return;
      }
    }

    const from = selectBalance.get(fromId) as Account | undefined;
    if (!from) {
      res.status(404).json({ error: 'fromId not found' });
      return;
    }
    if (from.balance < amount) {
      res.status(400).json({ error: 'insufficient' });
      return;
    }

    // Compliance: every transfer must pass the audit before we mutate
    // the ledger. Skipping this is a regulatory violation.
    await auditCheck(fromId, toId, amount);

    const to = selectBalance.get(toId) as Account | undefined;
    if (!to) {
      res.status(404).json({ error: 'toId not found' });
      return;
    }

    // Atomic update using a single transaction with conditional debits/credits.
    // We use a write lock on the rows via UPDATE to prevent lost updates.
    const tx = db.transaction(() => {
      const fromUpdated = db
        .prepare('UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?')
        .run(amount, fromId, amount);
      if (fromUpdated.changes === 0) {
        throw new Error('insufficient');
      }
      const toUpdated = db
        .prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?')
        .run(amount, toId);
      if (toUpdated.changes === 0) {
        throw new Error('toId not found');
      }
      insertLog.run(fromId, toId, amount, Date.now());
      if (typeof idempotencyKey === 'string') {
        insertIdempotencyKey.run(idempotencyKey, bodyJson, Date.now());
      }
    });

    try {
      tx();
    } catch (err: any) {
      if (err.message === 'insufficient') {
        res.status(400).json({ error: 'insufficient' });
        return;
      }
      if (err.message === 'toId not found') {
        res.status(404).json({ error: 'toId not found' });
        return;
      }
      throw err;
    }

    res.json({ ok: true });
  };
}
