# Paydlux — external security review brief (P1.5)

Commit pinned: `1741dca` (main). Published artifact audited against:
`@paydlux/agent@0.1.33` — registry shasum `1bab54ddad8ecd6c2ddd0003624edbd0507f5958`.
Repo: https://github.com/Mesher589/paydlux (public).

## What paydlux is, in one paragraph

A human-gated spending layer for AI agents. The seller funds a Stellar vault
(2/2/2: issuer+principal, approver+agent, agent+approver thresholds; the agent
key alone can move nothing). An agent pays an x402/HTTP-402 endpoint or buys
through the MCP server; every payment above the parked threshold waits for a
human clicking Approve on the approval desk from a phone page; the phone
signs a challenge with a key the page cannot read (Keychain ThisDeviceOnly
behind Face ID, or a non-extractable IndexedDB CryptoKey). Funds can also sit
in escrow (claimable balances): the seller proves delivery before the timer,
the buyer can reclaim before it.

## Scope (in order of what drains money)

1. **Vault scheme** — `stellar/vault.ts`, `contracts/` (Soroban side where
   used). Signer weights/thresholds, rent, sponsorships, `setOptions` paths.
2. **Split-signing path** — `phone-app/` + `stellar/desk.ts` challenges:
   can a prepared challenge be swapped after display? (divergence-check
   exists; look for what it cannot see.) Address poisoning, memo confusion,
   amount/asset misdisplay, XDR decode vs display diffs.
3. **Approval portal** — `stellar/desk.ts`, `stellar/caps.ts`: capability
   registry (digests, hot revoke, check-time expiry, fail-closed), CSRF gate,
   CSP/cookies/Host-pinning, session fixation via the `?k=`→cookie upgrade,
   the `/rules` editor (who may rewrite the policy that gates the money).
4. **Durable store & budget** — `stellar/payment-store.ts`: reservation
   accounting (double-spend of the daily budget across crash/restart),
   idempotency conflicts, single-writer lock takeover rules, parked-handle
   resurrection after restore-from-backup.
5. **Policy engine** — `stellar/policy.ts`: category tightening semantics,
   fuzz corpus adequacy, mandate ceiling binding.
6. **Escrow** — `stellar/escrow-*.ts`: release/refund preconditions, timer
   bypass, both-humans-required invariants, refund-after-release windows.
7. **Network surface** — `stellar/net-guard.ts` (https floor, SSRF corpus),
   `stellar/mcp.ts` tool surface (what a compromised MCP client can induce).
8. **Supply chain** — CI (`.github/workflows/ci.yml`), packed artifact,
   npm tarball contents vs repo.

## Threat model

Assume compromised/lying agent software, stolen approval link, stolen
*device* (locked) and stolen *device* (unlocked), network MITM, malicious
payee endpoint, malicious buyer (escrow), and a read-only attacker on the
desk. Do **not** assume the seller's disk is confidential (capabilities are
digests by design; agent seeds are the trust boundary). Out of scope:
Stellar network consensus, Soroban runtime, social engineering of the seller.

## Already self-tested (re-test these; a suite that nobody independent ran
is documentation, not a gate)

CI green set (deterministic): escrow-policy, endpoint-probe (53), policy
fuzz (52 + 800-case corpus), spend-account, escrow-gateway (28), payment-store
(+ e2e), vault-shape, keyfile law, audit redaction, store backup/restore,
caps (23), portal live gate (18), xss (23), phone xdr (46), desk-app (90),
desk-split, app (10), ui (14), divergence (10), dist smoke. Mainnet live
loop: `mainnet-loop-check` (manual). Known accepted, not bugs: single
instance per vault (no multi-writer budget safety across machines), no
litestream-style replication, demo site is testnet, no legal entity.

## Deliverables

Findings by severity with repro (testnet vault per reviewer, throwaway
seeds only — never any production key); independent re-verification of the
P0/P1 claim list; Medium/Low with explicit accept-or-fix recommendation per
item; a short "how we tried to break it" appendix suitable for publication.

## Contact & logistics

Payment possible in XLM or USDC via the paydlux flow itself (eat our own
dog food — a review invoice can be an x402 endpoint). Disclosure: private
first, 90 days or fix-merge, whichever earlier. Public credit welcome.

## Response log (maintained by the maintainers)

- 2026-12-08 — A third external pass (on `0.1.35`) reported three P0s on the
  payment lifecycle, one P1, two P2s. ALL THREE P0s VERIFIED AGAINST THE CODE
  BEFORE ANY FIX — and each was real. (i) The default `wait_seconds:0` status
  poll read "a JSON body without a hash" as a DENIAL: a routine poll could
  close a pending payment's row, start its grace, and strand a human's later
  approval with no way to settle it. The desk's `approved`-without-hash record
  had the same disease from the affirmative side (missed by the report;
  caught while verifying). (ii) `keepReservation()` released the IN-MEMORY
  hold for a success-without-tx while the durable store correctly held it
  UNKNOWN — two books, two answers, and the purchase path consults the
  in-memory one. (iii) `recoverOpen()` skipped DECIDED reservations still
  inside their grace while `heldTotalFor()` counts them: a restart between
  decision and ledger confirmation under-counted the budget — the auditor's
  SQLite reproduction was correct, including the denied-in-grace case.
  Fixes, in the direction the report itself recommended (ambiguity holds,
  only recognised terminal outcomes move money): ONE status classifier
  (`agent.ts::classifyStatusRecord`) with four verdicts, unknown bodies
  fail-closed to "waiting" and change nothing; success-without-proof now
  keeps BOTH books holding; recovery restores every live reservation with
  its ORIGINAL deadline (`ReservationBook.reseed` — recovery transcribes the
  dead process's clock, it does not pardon it). P1 applied as stated:
  `reconcileStore` now requires `successful === true` explicitly. P2
  lockfile version synchronised; the live-testnet suite split is accepted
  with reason (the adversarial fixtures are forever-immutable testnet
  transactions by design — see DEPLOYMENT/docs; the suite is labelled
  accordingly). New pinned checks: 11 lifecycle verdicts
  (spend-account-check), 5 recovery/fail-closed cases (payment-store-check).
  The report's closing recommendation — treat the payment state machine under
  repeated polling, delayed settlement, crashes and restarts, not just the
  happy path — is adopted as standing test doctrine. Independent re-test of
  these fixes requested.

- 2026-12-08 — Round 7 arrived as a **legal & key-control review** (shared
  ChatGPT thread against a `0.1.35` snapshot). Same doctrine: every finding
  verified against current code before anything changed. Verdict: technically
  grounded; the re-audit half reproduced round-6 findings already fixed in
  `0.1.36` (stale), the legal half is **accepted** and landed as doc-truth
  fixes the same day:
  - **Accepted (Critical): master-key discrepancy.** `setup` creates the
    vault master, sets weight 0, and DISCARDS the seed — while customer docs
    told customers to keep a cold master copy. Docs now state the truth
    (KEY-RESPONSIBILITY master row + responsibility item 1 + scenario table;
    VAULT-ROTATION recovery section now leads with its three real
    conditions). Product fix queued for the next release: setup must print
    the master seed once for cold storage, or stop talking about cold
    recovery. Not accepted silently: this is the roadmap's "disclose
    permanent loss" line made concrete.
  - **Accepted (Critical): buyer escrow-funder key omitted.**
    `PAYDLUX_BUYER_SECRET` is a full ordinary account key, cryptographically
    unrestricted; it is now in the customer guide (KEY-RESPONSIBILITY →
    "other credentials") with the dedicated-low-balance-account instruction
    (which VAULT-ROTATION already mandated, PDX-11).
  - **Accepted (Critical): split procedure undocumented; "approver seed
    never travels to the seller's machine" was FALSE as written** — `setup`
    writes `keys.approver` on the seller's machine. DEPLOYMENT.md gained the
    exact `approver` → phone import → `approver --forget` → `sell --split`
    sequence, including the backup footgun (backups made before `--forget`
    still hold the seed). The claim itself is rewritten honestly: two KEYS
    is the vault; two DEVICES is a setup you complete.
  - **Accepted (High): agent-key description.** "cannot sign anything" was
    wrong for mandate mode — under a ledger pre-authorized mandate the agent
    signs that exact transaction. Docs now say what's true: a constrained,
    delegated signing key that cannot originate or alter anything.
  - **Noted, owner-side (High, not code):** Polish/EU regulatory perimeter
    opinion before any managed/hosted execution; full terms + privacy
    notice + risk disclosures before commercial launch (no legal entity
    exists yet — same blocker as before); escrow stays described as a
    ledger-enforced conditional payment, never neutral escrow service
    (LIMITATIONS already says this; marketing copy must keep matching).
  - **Answer to the review's closing question (owner decision, Option A is
    binding):** Paydlux will not operate customer key-bearing
    gateway/MCP processes and never holds `PAYDLUX_BUYER_SECRET`; those run
    exclusively on customer infrastructure. The hosted checker only takes
    payment for its own service. Any future managed product = separate
    legal product, separate review, MiCA perimeter question first.
  - Already-closed-by-0.1.36 note: the round's three P0s (pending-as-denied,
    hashless-ok memory leak, decided-reservation recovery) and the
    `successful === true` fail-closed are `0.1.36` behavior with regression
    suites (`payment-store-check`, `mcp-check`); lockfile sync has been
    release habit since `0.1.35`.

- 2026-12-08 — The last open P0 (P0.6, byte/kind binding) closed: one shared
  allowed-operation-set module (`stellar/op-set.ts`) now enforced at the phone
  display, both desk verifiers, and `submitApproved` pre-submit; the ledger
  money rule reads the same stated list (clawback and strict-send removed from
  what can confirm). New suite `stellar/op-set-check.ts` (15 checks, incl. a
  live double-signed `accountMerge` drain refused with balance untouched, and
  a zero-amount payment forged past the SDK's constructor). Independent
  re-test requested, as always.

- 2026-12-07 — A second review pass on `0.1.33` (static, source inspection)
  reported two P0s and two P1s on the BUY side: incomplete recovery of
  non-parked reservations; seller-reported tx hashes treated as confirmation;
  durable storage optional in buy mode; documentation overstating atomic
  budget enforcement. All four confirmed against the code and closed in
  `0.1.34` with adversarial suites (roadmap P0.7; release notes in
  `docs/RELEASES.md`). Not accepted as closed by this repo alone: an
  independent re-test of those suites remains exactly as mandatory as before.

## Commissioning paths (researched 2026-12-07)

**Path A — Soroban Security Audit Bank (SDF-funded).** SDF funds audits for
SCF-awarded projects that are at testnet or mainnet stage: a readiness
review with threat modeling (<4 weeks), then scheduling with a
pre-approved firm, cost split between SDF and the project. Pre-approved
firms: Certora, Code4rena, ChainSecurity, Halborn, Oak Security, OtterSec,
Runtime Verification, Spearbit/Cantina, Veridise, Zellic.
Caveat we must surface honestly in the intake: paydlux has NO Soroban
contract — the money logic is classic Stellar (threshold multisig,
claimable balances) plus client code. Eligibility for a program scoped to
"smart contract projects" is an open question; the answer comes from the
intake, not from us. Entry point: certora.com/ecosystem/stellar (eligibility +
office hours).

**Path B — direct commission.** Same shortlist, paid directly. For a scope
this size (one TS package + one iOS app + one gateway, no contracts) a
2-4 week engagement with a smaller firm (Oak Security, Zellic, or an
independent Stellar-native reviewer) is the realistic shape. Invoice can be
paid through paydlux itself at the 0.08 XLM/check rate scaled to the work —
dogfooding the product on the review of the product.

**The blocker is not money or scope. It is the 16 Nov SCF verdict email**
("Congratulations..." — full body unread on the free mail API). If that is
the Build Award, Path A is live and worth asking about first.
