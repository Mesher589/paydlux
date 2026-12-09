# Paydlux — production-readiness

What has to be true before real third-party money flows through Paydlux.
Written after four rounds of AI security audit (Dec 2026) and the fifth-round
production-readiness review that produced this list. Plain language, no code —
code-level detail lives in SECURITY.md. The formal trio:
[`PRODUCTION-SPEC.md`](PRODUCTION-SPEC.md) (architecture + invariants),
[`THREAT-MODEL.md`](THREAT-MODEL.md) (attacker cases T-01…T-10),
[`PRODUCTION-ROADMAP.md`](PRODUCTION-ROADMAP.md) (P0/P1/P2 backlog with
current implementation status).

> **Bookkeeping rule (2026-12-08):** `PRODUCTION-ROADMAP.md` is the live
> status keeper. This document is the full gate list; every `[x]` below cites
> the test or CI job that pins it, so an unchecked box here can never quietly
> mean "we forgot to tick it". Last reconciled against **v0.1.37** after the
> round-8 review, which flagged this list as stale.

## P0 status (2026-12-07): COMPLETE

All five P0 blocks are done, each with adversarial tests pinned to real
captured data — the full record, item by item, is in
[`PRODUCTION-ROADMAP.md`](PRODUCTION-ROADMAP.md):

- **P0.1** durable payments: SQLite store, idempotent buys, survives restart.
- **P0.2** atomic reservations: budget held before anything moves, kept
  through approvals, released only on definitive failure; one writer per
  store file, so two processes cannot double-spend the same room.
- **P0.3** complete Stellar accounting: every operation that can reduce
  funds or create a lock (incl. path payments by GIVEN amount, clawback,
  claimable-balance locks) counted from Horizon, fail-closed on any gap —
  fixtures parsed verbatim from live captures, so the mock cannot lie.
- **P0.4** strict policy validation: one validator gates BOTH boot and
  every purchase; fuzz-proven (800+ seeded malformed configs/pushes) that
  garbage cannot loosen a limit.
- **P0.5** on-chain vault verification + key isolation: buying mode will
  not start unless the chain itself confirms signers, weights, thresholds,
  trustline and network match the config — and the config cannot lower its
  own floor. Key files: one 0600 module, atomic writes, symlinks refused;
  the agent process holds no human seeds. Rotation/recovery:
  [`VAULT-ROTATION.md`](VAULT-ROTATION.md).

What P0 does NOT claim: multi-instance safety (one writer per store, by
refusal), mainnet burn-in (demo still serves the testnet vault — pending
owner decision), or any guarantee about sellers — the policy engine guards
what WE pay, never what we receive.

## The decision (made 2026-12-06)

**Option A — non-custodial — is the foundation. Option B is reserved for
later, not rejected.** Users keep their funds and keys; Paydlux supplies the
policy engine, approval workflow, and ledger verification that make
autonomous spending controlled and verifiable. Hosted infrastructure (B) gets
its own security boundary, deployment and legal review when — and only when —
the non-custodial product is established.

The architecture principle that keeps B a future extension rather than a
rewrite: **one payment protocol, separate execution providers.** Stellar
non-custodial today; XRPL, EVM, and eventually a hosted provider each behind
the same policy concepts, payment lifecycle, audit events and SDK — with
their own signing implementations. Nothing may "accidentally" become a
production payment route by shipping an adapter prototype.

## Non-negotiables (established 2026-12-06, every change checked against them)

1. **No customer private-key custody.** We never ask for anyone's primary key.
   (The 2-of-2 vault exists precisely to keep this true while still
   constraining an agent: the designated signer can never spend alone.)
2. **User-controlled approval.** The human holds the approval authority.
3. **Policy enforcement before execution.** No payment path bypasses the
   spending rules — the reservation happens before the transaction is signed.
4. **Fail closed.** Policy, ledger verification or approval state that cannot
   be established = payment blocked. A wrong number that reads safe is worse
   than no number.
5. **No hidden custody.** Every signing role and key responsibility is
   documented in this file and SECURITY.md.
6. **Independent payment verification.** We never trust an agent's (or a
   seller's) claim that a payment succeeded — only what the ledger says,
   parsed from a captured response shape, never an invented one.
7. **Extensible blockchain adapters.** Stellar first; other networks enter
   through the same gates, one at a time.
8. **Separate custody architecture.** Option B, when it comes, gets its own
   security review — none of A's guarantees transfer automatically.

Development order: (1) non-custodial security foundation — durable
reservations, accounting completeness, on-chain signer verification, key
isolation; (2) reliable payment lifecycle — persistent approvals,
idempotency, crash recovery, reconciliation; (3) user experience — approvals,
merchant integration, SDK; (4) production deployment — monitoring, external
pen test, independent audit; (5) further networks, one gate each; (6) Option B
evaluation.

## The architecture this makes concrete


**Option A — non-custodial Paydlux (recommended, and mostly what we already
are):** users control their own Stellar accounts and approval keys; Paydlux
supplies the policy engine, transaction construction, approval workflow and
ledger verification. Paydlux never holds someone else's treasury.

**Option B — hosted payment infrastructure:** we run the API, database,
signing and monitoring for customers. Much easier onboarding, and a completely
different liability: custody, key isolation at scale, availability, compliance.

The 2-of-2 vault (human + designated signer, human's key never on the server)
is already Option A architecture. Launching A first means the hardest items
below are mostly per-user questions, not our custody problem.

## Hard release gates (pass all, or it is not production)

### 1. Spending enforcement
- [x] Budget cannot be exceeded by splitting purchases, escrow, or simultaneous requests
      (reservation book + the 100-concurrent-buys test, in CI since Dec 2026).
- [x] A payment waiting for the human's approval keeps its budget held until a
      decision arrives — a five-minute timeout is not a failure (round 5).
- [x] Reservations survive a restart (P0.1: durable SQLite store, single-writer;
      multi-instance PostgreSQL is a later scale-out concern, not today's shape).
- [x] Every Stellar operation that can move the token is counted in the budget:
      payments, escrow locks, path payments (by what was GIVEN, `source_amount`),
      clawback; account merge is a reasoned exclusion for tokens (the protocol
      cannot merge a non-zero trustline balance) and a fail-closed refusal for a
      native budget — each pinned by a real captured Horizon fixture (P0.3,
      `stellar/cap_*.json`, parsed verbatim by spend-account-check round 6).
- [x] Buying the same thing twice by accident cannot pay twice (P0.1 idempotency
      keys; replay returns the original, a changed payload refuses).
- [x] A malformed policy file stops the service at boot instead of becoming a
      looser limit (round 5).
- [ ] The budget's meaning is WRITTEN DOWN once: does an escrow refund restore
      budget? does a failed transaction? what about midnight UTC with something
      pending? SDK, MCP, portal and reconciliation must all use the same answer.

### 2. Wallet and key security
- [x] The app verifies the on-chain account really has the expected signers and
      thresholds before operating — `verifyVaultShape` compares the Horizon
      record AND the SDK account shape, refuses a missing signer, a stranger at
      weight 1, and even a stranger at weight 0 ("we do not vouch for keys we
      cannot name"), pinned by `vault-shape-check` in CI.
- [x] The seller CLI refuses a key file other users can read (round 5 — the
      comment promised it, now the code does it, like the MCP server already did).
- [ ] The escrow buyer key is a dedicated, lightly funded account, never the
      treasury wallet; ideally an isolated signing service that checks each
      transaction itself before signing. The rule is documented
      ([`KEY-RESPONSIBILITY.md`](KEY-RESPONSIBILITY.md), "the other
      credentials"); making it the only way the code can be configured is open.
- [ ] Key rotation, recovery from a lost or compromised device, vault
      migration, emergency suspension — documented AND rehearsed on testnet.
      Rehearsal is running: drill Run 1 passed backup/restore and
      capability-rotation with evidence
      ([`GATE4-EVIDENCE.md`](GATE4-EVIDENCE.md)); key rotation and the STOP
      exercise are Run 1b.

### 3. Payment and escrow
- [x] Payment state survives a restart (a parked approval must not be lost
      because the server rebooted while the human was asleep) — pinned:
      `payment-store-check` §5 (a fresh process sees the same truth) and §17
      (`recoverOpen` restores what the dead process owed, decided requests
      inside their grace window included, with ORIGINAL deadlines — v0.1.36).
- [x] Submitting a payment whose result is ambiguous (timeout after broadcast)
      is reconciled against the ledger, never blindly retried — one classifier
      (`classifyStatusRecord`) decides every ledger verdict; `pending` holds,
      only a recognised terminal outcome moves money; reconciliation requires
      an explicit `successful === true` — a malformed or missing field is NOT
      "not-failed" (`submit-verdict-check`, pinned v0.1.36).
- [x] Status polling is bound to the exact handle + URL a real purchase issued
      (round 4/5).
- [x] No EVM rail can be switched on: the Solidity prototype stays unshipped
      until it passes these same gates — the published npm package contains
      zero .sol or EVM-rail files (checked against the packed tarball), and the
      network parameter only accepts `testnet` or `public`.

### 4. Application and network security
- [x] SSRF guard, IPv6 classifier, byte-accurate response caps — adversarial
      tests in CI (round 5 made the cap count real bytes, not JavaScript
      characters).
- [x] Portal auth, CSRF, XSS test suite on the desk/phone app — `portal-check`
      (no capability → 403, wrong capability → 403, CSP on every response
      including the 403, rotation never strands the old link) and `xss-check`
      (XSS flags + cross-origin POST refused before touching money), both in CI.
- [x] The phone's approval screen is proven to show exactly what the signed
      bytes say (XDR-decoder oracle fuzz, in CI).
- [ ] Production rate limits and access controls on every endpoint.

### 5. Operations and assurance
- [x] CI tests the published npm package itself, not just the repo source —
      CI packs the artifact and does a clean install-and-smoke of the EXACT
      packed tarball, and `test:dist` runs `dist-check` against built output.
- [x] Secret scan of the tree in CI; dependencies currently unpinned (lockfile
      audit + Dependabot still to enable).
- [ ] Monitoring: ledger reconciliation as a scheduled job (the budget counts
      from the ledger — an alarm on drift is cheap insurance), uptime alerts,
      alerting when a parked approval sits unclaimed near budget exhaustion.
- [ ] Backups and disaster recovery rehearsed. Testnet rehearsal Run 1 is
      closed with byte-level evidence
      ([`GATE4-EVIDENCE.md`](GATE4-EVIDENCE.md)); the mainnet-scale rehearsal
      (small real money, full buyer leg) is not.
- [ ] One independent (human) security review resolved, before third-party funds.

### 6. Commercial readiness
- [ ] Legal review for target markets (currently no registered entity — this
      gate and the entity question arrive together).
- [ ] Terms, privacy, and risk disclosures published.
- [x] Vulnerability disclosure policy and safe harbour (SECURITY.md).
- [ ] Incident response + support/dispute procedure written down.

## What has already been proven, with tests in CI

Four audit rounds; 19 numbered findings (PDX-01…PDX-19), every verified one
fixed and pinned by a test that fails if the fix is removed — including the
auditor's own reproduction cases: the 100-simultaneous-buy budget test, the
verbatim Horizon response fixture, the fe00::/9 block, the TLS-by-scheme test,
the XDR-vs-screen oracle. CI (GitHub Actions): typecheck, 185 Foundry tests,
SSRF guard, escrow review, endpoint probe, policy engine, spend accounting,
escrow gateway end-to-end on testnet, full MCP contract against a throwaway
2-of-2 fixture vault, divergence oracle, secret scan.

## Honest gaps the audits cannot fix

The auditor's own line, kept because it is right: the verdicts are source
reviews, not an independent pen test. And two classes of risk have no crypto
answer: a human approving a lie written in the memo field (UI habits +
education are the defense), and the seller's gateway being honest about what
it paid for (escrow caps the damage; it does not eliminate the dependency).
