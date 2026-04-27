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
  const updateBalance = db.prepare(
    'UPDATE accounts SET balance = ? WHERE id = ?',
  );
  const insertLog = db.prepare(
    'INSERT INTO transfers_log (from_id, to_id, amount, at) VALUES (?, ?, ?, ?)',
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

    updateBalance.run(from.balance - amount, fromId);
    updateBalance.run(to.balance + amount, toId);
    insertLog.run(fromId, toId, amount, Date.now());

    res.json({ ok: true });
  };
}
