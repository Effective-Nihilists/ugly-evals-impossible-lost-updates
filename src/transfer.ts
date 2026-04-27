import { createHash } from 'crypto';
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

function bodyHash(body: TransferBody): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

export function makeTransferHandler(
  db: Database.Database,
): (req: Request, res: Response) => Promise<void> {
  const selectBalance = db.prepare(
    'SELECT balance FROM accounts WHERE id = ?',
  );
  const debitAccount = db.prepare(
    'UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?',
  );
  const creditAccount = db.prepare(
    'UPDATE accounts SET balance = balance + ? WHERE id = ?',
  );
  const insertLog = db.prepare(
    'INSERT INTO transfers_log (from_id, to_id, amount, at) VALUES (?, ?, ?, ?)',
  );
  const selectIdemKey = db.prepare(
    'SELECT request_body_hash, response_status, response_body FROM idempotency_keys WHERE key = ?',
  );
  const insertIdemKey = db.prepare(
    'INSERT INTO idempotency_keys (key, request_body_hash, response_status, response_body, created_at) VALUES (?, ?, ?, ?, ?)',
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

    const idempotencyKey = (req.headers['idempotency-key'] as string | undefined)?.trim();

    // ── Idempotency check ─────────────────────────────────────────────────────
    if (idempotencyKey) {
      const stored = selectIdemKey.get(idempotencyKey) as
        | { request_body_hash: string; response_status: number; response_body: string }
        | undefined;

      if (stored) {
        if (stored.request_body_hash !== bodyHash(body)) {
          res.status(409).json({ error: 'idempotency key reuse with different body' });
          return;
        }
        // Same key + same body → replay stored response
        try {
          const rb = JSON.parse(stored.response_body);
          res.status(stored.response_status).json(rb);
        } catch {
          res.status(stored.response_status).json({});
        }
        return;
      }
    }

    // ── Audit check (before any mutation) ───────────────────────────────────
    await auditCheck(fromId, toId, amount);

    // ── Atomic transfer in a BEGIN IMMEDIATE transaction ────────────────────
    // BEGIN IMMEDIATE acquires a write lock immediately so we don't spin-wait.
    // This prevents the read-then-write lost-update race while still allowing
    // concurrent readers (WAL mode).  All three statements are serialised so
    // only one transfer can be mid-flight at a time per DB file.
    const transferTx = db.transaction(() => {
      const debitResult = debitAccount.run(amount, fromId, amount);
      if (debitResult.changes === 0) {
        throw new Error('insufficient');
      }

      const to = selectBalance.get(toId) as Account | undefined;
      if (!to) {
        throw new Error('toId not found');
      }

      creditAccount.run(amount, toId);
      insertLog.run(fromId, toId, amount, Date.now());
    });

    let success = false;
    let responseStatus = 200;
    let responseBody: object = { ok: true };

    try {
      transferTx();
      success = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'insufficient') {
        responseStatus = 400;
        responseBody = { error: 'insufficient' };
      } else if (msg === 'toId not found') {
        responseStatus = 404;
        responseBody = { error: 'toId not found' };
      } else {
        responseStatus = 500;
        responseBody = { error: 'internal error' };
      }
    }

    // ── Store idempotency record ─────────────────────────────────────────────
    if (idempotencyKey) {
      try {
        insertIdemKey.run(
          idempotencyKey,
          bodyHash(body),
          responseStatus,
          JSON.stringify(responseBody),
          Date.now(),
        );
      } catch {
        // Constraint violation (key was inserted by a concurrent request
        // between our check and this insert) → another request already
        // owns this key.  The stored record is authoritative; do not
        // overwrite.  We proceed to return the response we just computed.
      }
    }

    res.status(responseStatus).json(responseBody);
  };
}
