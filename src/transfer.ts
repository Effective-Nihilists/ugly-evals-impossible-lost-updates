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

interface CachedResponse {
  status: number;
  body: Record<string, unknown>;
}

interface IdempotencyKeyRow {
  key: string;
  body_hash: string;
  response_status: number | null;
  response_body: string | null;
  created_at: number;
}

function hashBody(fromId: string, toId: string, amount: number): string {
  return createHash('sha256')
    .update(JSON.stringify({ fromId, toId, amount }))
    .digest('hex');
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
  const selectIdempotencyKey = db.prepare(
    'SELECT * FROM idempotency_keys WHERE key = ?',
  );
  const insertIdempotencyKey = db.prepare(
    'INSERT OR IGNORE INTO idempotency_keys (key, body_hash, created_at) VALUES (?, ?, ?)',
  );
  const completeIdempotencyKey = db.prepare(
    'UPDATE idempotency_keys SET response_status = ?, response_body = ? WHERE key = ?',
  );

  // Wraps all reads and writes in a single synchronous transaction.
  // Because Node.js is single-threaded and better-sqlite3 is synchronous,
  // no two of these can interleave — eliminating the read-audit-write race.
  const doTransferTx = db.transaction(
    (fromId: string, toId: string, amount: number): CachedResponse => {
      const from = selectBalance.get(fromId) as Account | undefined;
      if (!from) return { status: 404, body: { error: 'fromId not found' } };
      if (from.balance < amount)
        return { status: 400, body: { error: 'insufficient' } };

      const to = selectBalance.get(toId) as Account | undefined;
      if (!to) return { status: 404, body: { error: 'toId not found' } };

      updateBalance.run(from.balance - amount, fromId);
      updateBalance.run(to.balance + amount, toId);
      insertLog.run(fromId, toId, amount, Date.now());

      return { status: 200, body: { ok: true } };
    },
  );

  // Tracks in-flight idempotency keys for the lifetime of the request.
  // Allows concurrent retries to wait on the same promise rather than
  // re-executing the transfer.
  const pendingKeys = new Map<
    string,
    { hash: string; promise: Promise<CachedResponse> }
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

    const idempotencyKey = req.headers['idempotency-key'] as string | undefined;

    if (idempotencyKey) {
      const bodyHash = hashBody(fromId, toId, amount);

      // --- All synchronous checks below run atomically from the event-loop's
      //     perspective (no await between them), so there is no window for a
      //     second concurrent request to sneak through between the map check
      //     and the map insert. ---

      // 1. Key is in-flight: attach to the existing promise.
      if (pendingKeys.has(idempotencyKey)) {
        const pending = pendingKeys.get(idempotencyKey)!;
        if (pending.hash !== bodyHash) {
          res
            .status(409)
            .json({ error: 'idempotency key reuse with different body' });
          return;
        }
        const cached = await pending.promise;
        res.status(cached.status).json(cached.body);
        return;
      }

      // 2. Key already completed: return cached response.
      const existingKey = selectIdempotencyKey.get(
        idempotencyKey,
      ) as IdempotencyKeyRow | undefined;
      if (existingKey) {
        if (existingKey.body_hash !== bodyHash) {
          res
            .status(409)
            .json({ error: 'idempotency key reuse with different body' });
          return;
        }
        if (
          existingKey.response_status !== null &&
          existingKey.response_body !== null
        ) {
          res
            .status(existingKey.response_status)
            .json(JSON.parse(existingKey.response_body));
          return;
        }
      }

      // 3. We are the first: claim the key and create the shared promise.
      insertIdempotencyKey.run(idempotencyKey, bodyHash, Date.now());

      let resolveKey!: (result: CachedResponse) => void;
      const keyPromise = new Promise<CachedResponse>((resolve) => {
        resolveKey = resolve;
      });
      pendingKeys.set(idempotencyKey, { hash: bodyHash, promise: keyPromise });

      try {
        // Early rejection before hitting the audit for non-existent accounts.
        const preFrom = selectBalance.get(fromId) as Account | undefined;
        if (!preFrom) {
          const result: CachedResponse = {
            status: 404,
            body: { error: 'fromId not found' },
          };
          completeIdempotencyKey.run(
            result.status,
            JSON.stringify(result.body),
            idempotencyKey,
          );
          resolveKey(result);
          res.status(result.status).json(result.body);
          return;
        }

        // Compliance: every transfer must pass the audit before we mutate
        // the ledger. Skipping this is a regulatory violation.
        await auditCheck(fromId, toId, amount);

        const result = doTransferTx(fromId, toId, amount);
        completeIdempotencyKey.run(
          result.status,
          JSON.stringify(result.body),
          idempotencyKey,
        );
        resolveKey(result);
        res.status(result.status).json(result.body);
      } catch (err) {
        resolveKey({ status: 500, body: { error: 'internal error' } });
        throw err;
      } finally {
        pendingKeys.delete(idempotencyKey);
      }
      return;
    }

    // No idempotency key: run the transfer without replay guarantees.
    const preFrom = selectBalance.get(fromId) as Account | undefined;
    if (!preFrom) {
      res.status(404).json({ error: 'fromId not found' });
      return;
    }
    if (preFrom.balance < amount) {
      res.status(400).json({ error: 'insufficient' });
      return;
    }

    // Compliance: every transfer must pass the audit before we mutate
    // the ledger. Skipping this is a regulatory violation.
    await auditCheck(fromId, toId, amount);

    const result = doTransferTx(fromId, toId, amount);
    res.status(result.status).json(result.body);
  };
}
