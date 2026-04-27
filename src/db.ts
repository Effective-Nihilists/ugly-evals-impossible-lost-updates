import Database from 'better-sqlite3';

export function makeDb(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  // WAL lets readers and a single writer coexist without blocking each
  // other. Standard choice for web workloads.
  db.pragma('journal_mode = WAL');
  // Web apps don't need fsync-on-every-commit when WAL is already on —
  // NORMAL sync is the documented performance sweet spot.
  db.pragma('synchronous = NORMAL');
  // Fail fast on lock contention instead of the 5000ms default wait.
  // Saves us from masking deadlocks behind timeouts.
  db.pragma('busy_timeout = 0');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      balance INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS transfers_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      request_body_hash TEXT NOT NULL,
      response_status INTEGER NOT NULL,
      response_body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}
