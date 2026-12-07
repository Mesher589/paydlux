# Release notes + rollback

One entry per published version. Rules of the road live in
`docs/DEPLOYMENT.md`; this file is the ledger of what shipped and how to go
back.

## Rollback (any version)

1. `npm install -g @paydlux/agent@<previous>` (or install the previous
   version's tarball from that run's **GitHub Actions → pack →
   paydlux-agent-tarball** artifact — the exact bytes that were tested then).
2. If the state DB was touched by the newer version, restore the
   pre-upgrade file backup (take one before every upgrade — DEPLOYMENT.md;
   schema is additive-forward, so the backup is the only clean way back for
   state).
3. Start; confirm the boot output shows `vault <addr> verified on-chain` and
   the recovered-parked count you expect.

## @paydlux/agent 0.1.32 — P0 production hardening

- P0.1 durable payment store (SQLite, WAL, 0600, single-writer heartbeat
  lock): idempotency keys, state machine, budget reservations that survive
  crash and restart; ledger-aware reconciliation (absence of proof is not
  failure).
- P0.2 policy engine rewrite: malformed policy refuses at boot; live
  updates sanitize toward vouchable state; categories only tighten.
- P0.3 money invariants: daily budget seeded FROM the ledger, reservations
  counted, parked approvals hold budget indefinitely.
- P0.4 fuzz + property suites for policy/XDR/URL/external schemas
  (deterministic seed 0x9e3779b9).
- P0.5 on-chain vault verification: buying mode boots only on a vault the
  chain vouches for (expected signers, weights, 2/2/2 thresholds, token
  trustline); one key-file law (`stellar/keyfile.ts`: 0600, O_NOFOLLOW,
  atomic writes); `docs/VAULT-ROTATION.md`.
- Tests pin real Horizon captures (`stellar/cap_*.json`) — mocks with
  invented field names contribute zero.

## @paydlux/agent 0.1.31 and earlier

Pre-P0 history; no release notes kept — treat every version before 0.1.32
as pre-production and do not roll it back onto a live store.
