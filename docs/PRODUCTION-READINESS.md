# Paydlux — production-readiness

What has to be true before real third-party money flows through Paydlux.
Written after four rounds of AI security audit (Dec 2026) and the fifth-round
production-readiness review that produced this list. Plain language, no code —
code-level detail lives in SECURITY.md.

## The one decision everything else hangs on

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
- [ ] Reservations survive a restart and multiple server instances.
      Today they live in one process's memory; production needs a durable,
      transactional store (SQLite on one machine, PostgreSQL across machines).
- [ ] Every Stellar operation that can move the token is counted in the budget
      (payments and escrow locks are; path payments, account merge, clawback
      need the same treatment or a reasoned exclusion — with a real captured
      Horizon fixture each way).
- [ ] Buying the same thing twice by accident cannot pay twice (idempotency keys).
- [x] A malformed policy file stops the service at boot instead of becoming a
      looser limit (round 5).
- [ ] The budget's meaning is WRITTEN DOWN once: does an escrow refund restore
      budget? does a failed transaction? what about midnight UTC with something
      pending? SDK, MCP, portal and reconciliation must all use the same answer.

### 2. Wallet and key security
- [ ] The app verifies the on-chain account really has the expected signers and
      thresholds before operating — today it reads them out, it must verify them.
- [x] The seller CLI refuses a key file other users can read (round 5 — the
      comment promised it, now the code does it, like the MCP server already did).
- [ ] The escrow buyer key is a dedicated, lightly funded account, never the
      treasury wallet; ideally an isolated signing service that checks each
      transaction itself before signing.
- [ ] Key rotation, recovery from a lost or compromised device, vault
      migration, emergency suspension — documented AND rehearsed on testnet.

### 3. Payment and escrow
- [ ] Payment state survives a restart (a parked approval must not be lost
      because the server rebooted while the human was asleep).
- [ ] Submitting a payment whose result is ambiguous (timeout after broadcast)
      is reconciled against the ledger, never blindly retried.
- [x] Status polling is bound to the exact handle + URL a real purchase issued
      (round 4/5).
- [ ] No EVM rail can be switched on: the Solidity prototype stays unshipped
      until it passes these same gates.

### 4. Application and network security
- [x] SSRF guard, IPv6 classifier, byte-accurate response caps — adversarial
      tests in CI (round 5 made the cap count real bytes, not JavaScript
      characters).
- [ ] Portal auth, CSRF, XSS test suite on the desk/phone app.
- [x] The phone's approval screen is proven to show exactly what the signed
      bytes say (XDR-decoder oracle fuzz, in CI).
- [ ] Production rate limits and access controls on every endpoint.

### 5. Operations and assurance
- [ ] CI tests the published npm package itself, not just the repo source.
- [x] Secret scan of the tree in CI; dependencies currently unpinned (lockfile
      audit + Dependabot still to enable).
- [ ] Monitoring: ledger reconciliation as a scheduled job (the budget counts
      from the ledger — an alarm on drift is cheap insurance), uptime alerts,
      alerting when a parked approval sits unclaimed near budget exhaustion.
- [ ] Backups and disaster recovery rehearsed.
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
