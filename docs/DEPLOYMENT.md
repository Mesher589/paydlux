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

## Two-device split (make "your second signature" actually separate)

The default `paydlux setup` + `paydlux sell` shape holds BOTH human keys on
one machine — the seller start banner warns you about exactly this. The
vault still needs two signatures to move money, but "two devices" only
becomes true when you complete these steps in order:

1. On the seller machine: `paydlux approver` — it prints the approver seed
   once, for transfer.
2. On your phone/approver device: import that seed into the approver app.
   It stores the key as **non-extractable** WebCrypto — the device keeps the
   key object, the page cannot read it back.
3. Back on the seller machine: `paydlux approver --forget` — deletes the
   approver seed from the vault file for good. Verify: the key is gone from
   the file; the seller banner no longer prints the both-keys warning.
4. Start with `paydlux sell --split --tls` — the gateway process refuses to
   load an approver even if the file somehow still had one.

Honest footguns, stated out loud: **until step 3 you are not split** — and
every backup made before step 3 still contains the approver seed, so either
re-make backups after `--forget` or destroy the old copies. `--split` alone
only governs the process; it does not scrub the file. If the seed leaked
during the window (screen, cloud-synced folder), rotate the approver
(`docs/VAULT-ROTATION.md`) instead of hoping.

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
   the chain — the ledger, not the file, is the final word. The restart
   re-seed covers EVERY open reservation, including one whose approval handle
   was never written (crash mid-buy). Since 0.1.34 a buy-capable `paydlux mcp`
   REFUSES to start without `PAYDLUX_STATE_DB` at all;
   `PAYDLUX_INSECURE_STATE=1` exists only as a loud, unsupported exception.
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

## Approval links: issue, rotate, revoke (P1.2)

The approval link IS a capability: whoever holds it can approve money. It is
no longer one eternal secret. `paydlux sell` keeps a registry beside the
seller config (`paydlux-vault.json.caps.json`, 0600, secrets stored ONLY as
digests — the desk can verify a link but cannot mint one from its own disk):

- `paydlux caps list` — every link ever issued: live, revoked (dated
  tombstone), or expired.
- `paydlux caps issue --label "sebastian's iphone" --ttl-days 90` — mint a
  link. The secret prints ONCE; the desk accepts it on its next request.
- `paydlux caps revoke <id>` — that link 403s on the desk's NEXT request.
  No restart, no cache. The registry is read fresh per request; a registry
  that cannot be read refuses EVERYTHING and raises an ALERT line (absence
  of readable proof is never proof of authority).

**Lost phone:** revoke its capability — portal access dies instantly. The
signing key itself lives on the phone (Keychain, `ThisDeviceOnly`), so a
stolen approver key is removed by rotating the vault's approver signer:
`docs/VAULT-ROTATION.md`. Both halves of "device lost" are covered; neither
requires trusting the device again.
**Rotate without drama:** issue the new link, hand it over, THEN revoke the
old — the overlap is a second, so a seller is never mid-decision with a dead
link. The pre-P1.2 static key auto-migrated as capability `legacy`; revoke
it once every approver holds a named link.

## Key rotation

See `docs/VAULT-ROTATION.md` — invariants, additive-then-drop rotation,
revocation, why master-alone recovery is deliberately unreachable, and the
cold-master insurance policy.
