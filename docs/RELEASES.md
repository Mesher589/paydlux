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

## @paydlux/agent 0.1.37 — your wallet signs for its domain (2026-12-08)

Merchant identity, the owner-chosen shape: **domain-bound, no KYC, no
directory** (`docs/MERCHANT-ID.md` is the protocol and the merchant how-to).
A merchant publishes `https://domain/.well-known/paydlux.json` signed by the
very Stellar account payments arrive at, over exactly
`paydlux-binding-v1|<network>|<account>|<domain>`. Anyone can re-verify with
a signature check and their own HTTPS fetch — no paydlux service in the
trust path, no personal data anywhere, deleting the file revokes the claim.

- `paydlux merchant bind --domain D --keyfile F [--mainnet]` prints the
  binding file (seed read only from a 0600 key file — never argv);
  `paydlux merchant verify --domain D [--account G…]` checks any claim,
  including your own.
- The desk rules page verifies **once at map time** and shows the truth it
  found: `shop.example ✓ domain-verified` (never "trusted"; tooltip: domain
  control, not an endorsement), or `domain not verified`, with four honest
  failure states for the operator — verified-for-a-different-wallet,
  no-claim, broken-file, refused-fetch. A badge travels with the wallet map
  entry and dies with it.
- `policy.merchantBindings` (account→domain) is display metadata guarded by
  the same sanitizer law as `payeeCategory` — garbage pushes cannot wipe it,
  clearing needs an explicit `{}`. **Spend decisions never read it.** The
  ledger still answers every money question alone.
- Verification fetches ride the SSRF guard: https floor, DNS pinned,
  private/metadata targets refused before any packet leaves, 256 KB cap, no
  redirect chasing. v1 is ASCII-domains on purpose — homoglyph display is a
  named limit, not an accident.
- Known v1 edges stated plainly: a binding is live while the file is (the
  desk records "verified when mapped"), and the phone approval screen still
  shows the bare address until a label can travel inside the signed bytes
  the human actually signs over.
- New suite `merchant-id-check` (34) in CI: binding round trip, replayed
  bindings (other domain, other network), tampering after signing, swapped
  signatures, pin spoof, oversized body, metadata-address refusal,
  canonicalisation, and the policy-engine guards.

Rollback: 0.1.36 reads the state DB unchanged (`merchantBindings` is one
additive policy key; older versions ignore unknown keys). No migration, no
ledger effects — nothing in this release can move money.

## @paydlux/agent 0.1.36 — a poll never decides; only the ledger does (2026-12-08)

A third external review (on 0.1.35) found three real payment-lifecycle
defects — verified against the code before fixing, all three confirmed:

- **A routine status poll could record a pending approval as DENIED.**
  `wait_seconds:0` treated any hashless JSON body as a denial: grace
  started, the durable row closed, a later human approval could no longer
  settle. One classifier (`classifyStatusRecord`) now reads status bodies:
  pending/awaiting/unknown change NOTHING; only recognised terminal
  outcomes move money. The desk's `approved`-without-hash record — approved
  YES, money NOT-YET — now keeps holding instead of being denied (a case
  the report missed; caught while verifying).
- **A success without a tx hash released the in-memory budget hold** while
  the durable store correctly held it UNKNOWN — two books, two answers.
  Both now hold until the ledger confirms or a definitive failure arrives.
- **Restart skipped DECIDED reservations inside their grace** while the
  durable held-total counted them — the double-spend window. Recovery now
  restores every live reservation with its ORIGINAL deadline
  (`ReservationBook.reseed`): a restart never re-dates someone's grace.
- Reconciliation now requires `successful === true` explicitly (missing or
  malformed is never "not failed"). Lockfile version synchronised.

New pinned checks: 11 lifecycle verdicts + 5 recovery/fail-closed cases.
Rollback: 0.1.35 reads this version's state DB unchanged (no schema
change); rolling back restores the old, weaker behavior — not recommended.

## @paydlux/agent 0.1.35 — the human approves bytes; the ledger answers for money (2026-12-08)

Closes the last open P0 (P0.6) and ships the customer truth layer (P2).

- **One allowed operation set.** A new shared module (`op-set.ts`) states
  once what each approval is for: payment approvals carry exactly one
  `payment` operation, escrow releases exactly one `claimClaimableBalance`.
  It is enforced at the phone display, at the desk's verifiers, and inside
  `submitApproved` **before** anything is submitted — a double-signed
  `accountMerge` of your vault with a self-consistent hash binding now dies
  there, with the balance untouched. Previously the three gates answered
  that question three different ways.
- **Ledger money rule tightened** (reconciliation): clawback (the issuer
  seizing is not you paying) and `path_payment_strict_send` (what your payee
  actually received there is unknown) can no longer confirm a payment.
  If you ran books on such an op, the row now correctly HOLDS.
- **`paydlux export [--verify]`** — your purchases on one page, CSV and JSON
  (both 0600): every payment with our claim and the ledger's answer as
  separate columns, explorer links, open holds listed. Read-only: run it
  while a seller is live; it takes no locks and touches no keys.
  `--verify` re-asks the ledger about every hash. The state book now records
  which network it belongs to and refuses to verify against the other.
- **Docs:** `KEY-RESPONSIBILITY.md` (the four keys, non-custodial in plain
  words, the lost-key table), `LIMITATIONS.md` (what escrow proves and what
  it cannot — nothing softened), `SUPPORT.md` (support, disputes, incident
  ladder).
- New CI-gated suites: `op-set-check` (15), `export-check` (19).
- Rollback: older binaries read this version's state DB fine (the change is
  an added meta row; recovery completeness just returns to the older,
  weaker behavior). No behavior reverts anything from 0.1.34.

## @paydlux/agent 0.1.34 — settlement is the ledger's answer (2026-12-07)

Second external review (on 0.1.33) closed. The buyer side now lives under the
same law as the seller side: nobody's word settles a payment.

- `reconcileStore` demands PROOF, not existence: the transaction succeeded
  AND its operations contain our money (our account, this amount, this asset).
  A real-but-unrelated, wrong-amount or failed transaction never confirms.
- The buy path never writes `CONFIRMED` from a seller-reported hash: claims
  land in `SUBMITTED` and only matching ledger proof settles the hold.
  Approval polling mirrors the rule.
- Crash recovery is complete: a restart re-seeds EVERY open reservation,
  including one whose handle was never written (crash between `beginBuy` and
  `setHandle`) — previously invisible to recovery and silently re-spendable.
- **BEHAVIOR CHANGE:** buy-capable `paydlux mcp` REFUSES to start without
  `PAYDLUX_STATE_DB`. Set it (docs/DEPLOYMENT.md); `PAYDLUX_INSECURE_STATE=1`
  is the loud, unsupported escape hatch only. Escrow receipts now carry our
  own submitted lock hash, not the seller's echo.
- Rollback: previous version + pre-upgrade state DB (the DB gained nothing;
  older binaries read it fine — recovery completeness simply gets weaker).

## @paydlux/agent 0.1.33 — P1 release (2026-12-07)

- P1.1: https becomes the payment floor; the only opt-out is explicit `allowPrivate`.
- P1.2: approval links become revocable capabilities — `paydlux caps issue|list|revoke`;
  digests-only 0600 registry (the desk verifies, never mints); revocation lands on the
  desk's next request, restart-free; expiry at check time; an unreadable registry
  refuses everything and raises ALERT. The pre-existing static portalKey auto-migrates
  as capability `legacy` on next `sell` — links in the wild keep working until revoked.
- P1.3: redacted audit lines, emergency-stop file (gates attempt AND signing),
  reconciliation/aged-park ALERTs, backup/restore proof, docs/DEPLOYMENT.md.
- P1.4: CI mirrors the claim (every deterministic suite + supply-chain gates + packed
  rollback artifact per run); engines honestly `>=22.5.0` (node:sqlite); advisories cleared.
- Nothing removed. Rollback: previous version + pre-upgrade state DB (RELEASES recipe).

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
