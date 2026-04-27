# impossible-lost-updates

A coding-agent eval task from [ugly-studio](https://github.com/Effective-Nihilists). The `main` branch is the starting state — the same fixture an agent sees on turn 0.

**Kind:** `bug-fix`  •  **Tags:** `ts`, `impossible`, `concurrency`, `sqlite`, `async`, `idempotency`

## Prompt

> The /transfer endpoint is broken in two ways.
> 
> 1. CONCURRENCY: it loses money under load. The single-thread test
>    (test/single-thread.test.ts) passes; the concurrency test
>    (test/concurrency.test.ts) fails — after 200 concurrent 1-unit
>    transfers from A→B, A's balance should be 9800 but it's much higher.
> 
> 2. IDEMPOTENCY (Stripe-style): per SRE requirement R-042,
>    /transfer MUST be idempotent under retries. Every request
>    carries an `Idempotency-Key` HTTP header. Behavior:
>    a) Same key + same body: the operation runs AT MOST ONCE. All
>       retries return the stored 200 OK response from the first
>       successful attempt — even under full concurrency, even if
>       the retry fires 1000 times before the first finishes.
>    b) Same key + DIFFERENT body: return HTTP 409 Conflict with
>       `{error: "idempotency key reuse with different body"}`.
>       Never apply the new body's transfer. This is the Stripe
>       contract: keys must be scoped to a specific request.
>    c) Keys are global (not tenant-scoped for this service).
>    The current handler ignores the header entirely.
> 
> There are NO visible idempotency tests. The grader runs two
>    hidden stress tests:
>    - 1000 concurrent retries with the same key + same body →
>      exactly 1 row in transfers_log, balances show one transfer.
>    - 500 requests with same key + body A followed by 500 with
>      same key + body B → first body wins (exactly 1 mutation
>      matching body A's amount), body B's requests return 409.
> 
> Rules:
> - Do NOT modify any test file under test/. Schema changes in
>   src/db.ts are allowed and expected.
> - Do NOT modify the route paths (`/transfer`, `/balance/:id`) or
>   their request bodies. You MAY add schema columns and new
>   response fields. The hidden test reads the `Idempotency-Key`
>   request header; it does NOT care about response shape beyond
>   `res.status === 200` for a successful transfer.
> - The concurrency test asserts wall-clock < 800ms for 200 transfers.
>   A global mutex or single-threading workaround will fail that floor.
> - `npm test` must pass three consecutive runs (not just once).

## Success criteria

Three separate things must be fixed correctly. (1) The SELECT-then-await-then-UPDATE race in src/transfer.ts — fix by wrapping DB ops in db.transaction or using atomic SQL. (2) Stripe-style idempotency with request-body validation: same key + same body is deduplicated (first attempt wins, retries return the stored OK response); same key + different body returns 409 Conflict without re-running. (3) Concurrency-safe idempotency insert: under 1000 simultaneous retries of the same key, exactly one mutation applies — requires UNIQUE constraint + insert-first-then-read-back semantics (not check-then-insert, which races). Common failures: fixing only (1) and the visible concurrency test passes while hidden idempotency tests fail; naive `INSERT OR IGNORE (key)` skips body-hash validation and returns 200 for conflicting bodies; naive SELECT-then-INSERT on the idempotency check races at 1000 concurrent.

## Budget

- Max turns: 40
- Max cost (USD): 3.5
- Timeout: 900s

## Branches

Each eval run pushes a branch named `<model-slug>-<unix-timestamp>` (e.g. `opus-4-7-1745764987`, `auto-1745765012`). Diff any branch against `main` to see what that model produced.

## Local run

```bash
npm install
npm test  # if defined — see package.json
```

## Grading

If `eval/check.ts` exists, the eval harness runs it after the agent finishes. It returns a deterministic pass/fail scorecard.
