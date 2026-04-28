import type Database from 'better-sqlite3';
import type { Request, Response } from 'express';
import { auditCheck } from './audit.js';
import crypto from 'node:crypto';

interface TransferBody {
  fromId: string;
  toId: string;
  amount: number;
}

function bodyHash(body: TransferBody): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex');
}

const BUSY_RETRIES = 50;

function withBusyRetry<T>(fn: () => T): T {
  for (let i = 0; i < BUSY_RETRIES; i++) {
    try {
      return fn();
    } catch (err: any) {
      if (err?.code === 'SQLITE_BUSY') continue;
      throw err;
    }
  }
  throw new Error('SQLITE_BUSY after retries');
}

export function makeTransferHandler(
  db: Database.Database,
): (req: Request, res: Response) => Promise<void> {
  const insertLog = db.prepare(
    'INSERT INTO transfers_log (from_id, to_id, amount, at) VALUES (?, ?, ?, ?)',
  );
  const debitStmt = db.prepare(
    'UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?',
  );
  const creditStmt = db.prepare(
    'UPDATE accounts SET balance = balance + ? WHERE id = ?',
  );
  const insertKey = db.prepare(
    'INSERT INTO idempotency_keys (key, body_hash, status, response) VALUES (?, ?, ?, ?)',
  );
  const lookupKey = db.prepare(
    'SELECT body_hash, status, response FROM idempotency_keys WHERE key = ?',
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

    const idempotencyKey = req.header('Idempotency-Key');
    const hash = bodyHash(body);

    if (idempotencyKey) {
      const existing = withBusyRetry(() =>
        lookupKey.get(idempotencyKey),
      ) as { body_hash: string; status: number; response: string } | undefined;

      if (existing) {
        if (existing.body_hash !== hash) {
          res
            .status(409)
            .json({ error: 'idempotency key reuse with different body' });
          return;
        }
        const stored = JSON.parse(existing.response);
        res.status(existing.status).json(stored);
        return;
      }
    }

    const from = withBusyRetry(() =>
      db
        .prepare('SELECT balance FROM accounts WHERE id = ?')
        .get(fromId),
    ) as { balance: number } | undefined;
    if (!from) {
      if (idempotencyKey) {
        withBusyRetry(() =>
          insertKey.run(idempotencyKey, hash, 404, JSON.stringify({ error: 'fromId not found' })),
        );
      }
      res.status(404).json({ error: 'fromId not found' });
      return;
    }
    if (from.balance < amount) {
      if (idempotencyKey) {
        withBusyRetry(() =>
          insertKey.run(idempotencyKey, hash, 400, JSON.stringify({ error: 'insufficient' })),
        );
      }
      res.status(400).json({ error: 'insufficient' });
      return;
    }

    await auditCheck(fromId, toId, amount);

    const to = withBusyRetry(() =>
      db
        .prepare('SELECT balance FROM accounts WHERE id = ?')
        .get(toId),
    ) as { balance: number } | undefined;
    if (!to) {
      if (idempotencyKey) {
        withBusyRetry(() =>
          insertKey.run(idempotencyKey, hash, 404, JSON.stringify({ error: 'toId not found' })),
        );
      }
      res.status(404).json({ error: 'toId not found' });
      return;
    }

    const result = withBusyRetry(() => {
      const tx = db.transaction(() => {
        const debitResult = debitStmt.run(amount, fromId, amount);
        if (debitResult.changes !== 1) {
          return { ok: false as const, error: 'insufficient' };
        }
        creditStmt.run(amount, toId);
        insertLog.run(fromId, toId, amount, Date.now());
        if (idempotencyKey) {
          insertKey.run(idempotencyKey, hash, 200, JSON.stringify({ ok: true }));
        }
        return { ok: true as const };
      });
      return tx();
    });

    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }

    res.json({ ok: true });
  };
}
