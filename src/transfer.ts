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

interface CachedResult {
  status: number;
  body: unknown;
}

function hashBody(body: TransferBody): string {
  return `${body.fromId}|${body.toId}|${body.amount}`;
}

export function makeTransferHandler(
  db: Database.Database,
): (req: Request, res: Response) => Promise<void> {
  const selectBalance = db.prepare(
    'SELECT balance FROM accounts WHERE id = ?',
  );
  const updateDebit = db.prepare(
    'UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?',
  );
  const updateCredit = db.prepare(
    'UPDATE accounts SET balance = balance + ? WHERE id = ?',
  );
  const insertLog = db.prepare(
    'INSERT INTO transfers_log (from_id, to_id, amount, at) VALUES (?, ?, ?, ?)',
  );

  const applyTransfer = db.transaction(
    (fromId: string, toId: string, amount: number): CachedResult => {
      const to = selectBalance.get(toId) as Account | undefined;
      if (!to) {
        return { status: 404, body: { error: 'toId not found' } };
      }
      const debit = updateDebit.run(amount, fromId, amount);
      if (debit.changes === 0) {
        return { status: 400, body: { error: 'insufficient' } };
      }
      updateCredit.run(amount, toId);
      insertLog.run(fromId, toId, amount, Date.now());
      return { status: 200, body: { ok: true } };
    },
  );

  async function processTransfer(
    fromId: string,
    toId: string,
    amount: number,
  ): Promise<CachedResult> {
    const from = selectBalance.get(fromId) as Account | undefined;
    if (!from) {
      return { status: 404, body: { error: 'fromId not found' } };
    }
    if (from.balance < amount) {
      return { status: 400, body: { error: 'insufficient' } };
    }
    await auditCheck(fromId, toId, amount);
    return applyTransfer(fromId, toId, amount);
  }

  const idemCache = new Map<
    string,
    { bodyHash: string; promise: Promise<CachedResult> }
  >();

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

    const idemKey = req.header('Idempotency-Key');
    if (idemKey) {
      const bodyHash = hashBody(body);
      const existing = idemCache.get(idemKey);
      if (existing) {
        if (existing.bodyHash !== bodyHash) {
          res
            .status(409)
            .json({ error: 'idempotency key reuse with different body' });
          return;
        }
        const result = await existing.promise;
        res.status(result.status).json(result.body);
        return;
      }
      let resolveFn!: (r: CachedResult) => void;
      let rejectFn!: (e: unknown) => void;
      const promise = new Promise<CachedResult>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });
      idemCache.set(idemKey, { bodyHash, promise });
      try {
        const result = await processTransfer(fromId, toId, amount);
        resolveFn(result);
        res.status(result.status).json(result.body);
      } catch (err) {
        rejectFn(err);
        idemCache.delete(idemKey);
        throw err;
      }
      return;
    }

    const result = await processTransfer(fromId, toId, amount);
    res.status(result.status).json(result.body);
  };
}
