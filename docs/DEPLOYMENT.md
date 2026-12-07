# Deployment (single instance, and what that assumes)

Roadmap P1.3's documentation box. Read this before putting real money behind
`paydlux mcp`; the security invariants only hold under the filesystem model
described here.

## Supported model: ONE instance per vault

One MCP server process per vault config, on one machine, with the state DB on
that machine's local disk.

- **Why single:** the budget reservation book is in-process, and the durable
  store's cross-process safety is a *single-writer* heartbeat lock on the DB
  file. A second live process on the same DB file is refused at open (good);
  two machines each with their own DB copy is NOT detected (bad) — each would
  enforce its own budget. Multi-instance budget safety is explicitly not
  claimed (PRODUCTION-SPEC §6) and nothing here provides it.
- **Filesystem assumptions:** SQLite WAL needs a real local filesystem.
  Do not put the state DB on NFS/FUSE/network volumes — the heartbeat's
  liveness probe and the writer lock both assume POSIX local semantics.
  The DB file, its `-wal`, and the stop file must all be on the same box.
- **Runtime:** Node **>= 22.5** — the durable store imports `node:sqlite`,
  which does not exist below that. `package.json` `engines` pins the floor;
  CI runs on 22.x LTS so the floor is exercised on every push.
- **Permissions:** the state DB is 0600 like every key file (the store itself
  enforces this). The vault/agent config must be 0600 (enforced at load).

## Emergency stop (P1.3)

To freeze ALL new purchases now: `touch` the stop file.

- Default path: `<vault-config>.STOP` (e.g. `paydlux-vault.json.STOP`), or
  set `stop_file` in the vault config, or export `PAYDLUX_STOP_FILE`.
- Effect is instant and needs no restart: every `paydlux_buy` is refused
  with `emergency_stop` before the seller is contacted, and the signing-time
  `authorize` refuses independently — two gates.
- Already-parked approvals are untouched: the human can still decide them.
- Remove the file to resume. Proven end-to-end by `payment-store-e2e-check`.

## Backups and restore

The entire money-memory is the state DB file. Recipe:

1. Back up while the writer is cleanly stopped (or rely on the hourly cadence
   of file-level snapshots accepting the tiny in-flight risk). A clean close
   checkpoints the WAL, so **one plain file copy is a complete backup** —
   proven by `stellar/store-backup-check.ts` (parked handles, idempotency
   keys, and conflicts all survive the round trip byte-for-byte).
2. Restoring is pointing `PAYDLUX_STATE_DB` at the copy and starting. The
   server re-seeds parked approvals, re-holds their budget, and the hourly
   ledger reconciliation reconciles everything `SUBMITTED`/`UNKNOWN` against
   the chain — the ledger, not the file, is the final word.
3. Back up before, not after, every upgrade and every vault rotation.

## Upgrade, rollback

- Pin the exact npm version (`@paydlux/agent@x.y.z`); upgrades are `npm i -g`
  of the next pinned version, rollbacks are `npm i -g` of the previous one.
- The SQLite schema is additive-forward only; before any upgrade, take the
  file backup above — that backup IS the rollback artifact for state.
- After upgrade: `paydlux mcp` boot output must show the vault `verified
  on-chain` line (P0.5) and the recovered-parked count you expect.

## Logs, audit lines, alerts

Everything human- and machine-important goes to **stderr**; stdout is pure
JSON-RPC. Three greps cover operations:

- `grep '^paydlux audit ' | tail` — one JSON object per money decision:
  `buy.attempt / buy.refused / buy.reserved / buy.duplicate / buy.parked /
  buy.settled (txHash) / buy.failed / stop.active / alert.*`. Lines are
  structurally incapable of containing a seed or raw key (masked by shape
  and by field name — `audit-check.ts` proves it); correlation is by the
  `corr` field (the payment id) — one purchase is one grep.
- `grep 'ALERT'` — reconciliation failure, parked approval older than 24h,
  and the vault-shape re-check (hourly): a signer/threshold that changed on
  chain after boot fires here, so take every `ALERT` line seriously — stop
  purchases, read the faults, run the rotation runbook if it names a signer.
- `grep 'REFUSING'` — boot-time refusals (policy, vault mismatch, legacy
  seeds): the server that refuses to start is working correctly.

## Key rotation

See `docs/VAULT-ROTATION.md` — invariants, additive-then-drop rotation,
revocation, why master-alone recovery is deliberately unreachable, and the
cold-master insurance policy.
