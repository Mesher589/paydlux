# Paydlux Production Roadmap — Option A

This backlog turns `PRODUCTION-SPEC.md` into implementation work. Priority is based on financial risk, not development convenience.

> **Implementation status (2026-12-06, this repo's main branch).**
> This roadmap arrived from the audit conversation; the boxes are its own
> acceptance criteria, left as the auditor wrote them. What is ALREADY done
> and pinned in CI (so a fresh contributor does not redo it):
> - **P0.2 — in-process part done:** the reservation book (`stellar/policy.ts`)
>   reserves synchronously before signing, keeps parked approvals held until
>   a definitive decision (`park`/`decide`, commit 4376204), and the 100-concurrent-buy
>   ceiling test is in CI (`stellar/spend-account-check.ts`, block "(4)",
>   since cee57d6). NOT done: durable/cross-process reservations, shared backend.
> - **P0.3 — partial:** payments and escrow creates are counted from VERBATIM
>   captured Horizon responses with a negative-fiction guard
>   (`spend-account-check.ts` CAPTURE/FICTION, live probe `stellar/live-pdx18-probe.ts`,
>   since 16d08d1). NOT done: remaining operation types, refund/claim policy,
>   scheduled reconciliation.
> - **P0.4 — mostly done:** the PolicyEngine CONSTRUCTOR refuses bad limits,
>   contradictory escrow windows and unknown field names at boot (4376204);
>   update() sanitizes live pushes; both paths pinned in spend-account-check.
>   NOT done: property-based fuzzing of the validator.
> - **P0.5 — partial:** every key loader (CLI `loadVault` and the MCP loader)
>   refuses files readable by others. NOT done: on-chain signer/threshold
>   VERIFICATION (we read config, do not verify it), escrow-funder key
>   isolation, rotation runbooks.
> - **P0.6 — partial:** the phone decodes the exact signed XDR bytes and a CI
>   oracle fuzz proves screen == signed bytes (`phone-app/divergence-check.ts`,
>   10/10 with seeded tamper cases). NOT done: binding approval to the exact
>   transaction hash/payment ID pair.
> - **P1.1 — mostly done:** net-guard blocks private/mapped/multicast shapes
>   (incl. `fe00::/9`), pins the resolved IP (DNS-rebinding), never chases
>   redirects, TLS follows the URL scheme, and streams under a BYTE-accurate
>   cap that rejects rather than truncating (4376204; adversarial corpus in
>   `stellar/net-guard-check.ts`, in CI since ae74f01). NOT done: granular
>   connect/header timeouts, response schema validation, custom-fetch bypass review.
> - **P0.1 — DONE for single-instance mode:** durable payments/reservations
>   (`stellar/payment-store.ts`, `PAYDLUX_STATE_DB`), idempotency with
>   conflict refusal, restart recovery of parked approvals re-seeded into the
>   budget AND into the exact status-URL grant — pinned by unit + real-server
>   e2e suites in CI. Reconciliation ENGINE for `UNKNOWN` outcomes is
>   scheduled work (P1.3).
> - **P1.4 — partial:** CI runs typecheck + all adversarial suites + secret
>   scan. NOT done: testing the published npm artifact, lockfile audit +
>   Dependabot, signed releases.

**Release target:** Customer-operated, single-instance, non-custodial Stellar deployment. Multi-instance operation is not claimed until the shared-store work is complete and tested.

## P0 — Release blockers

### P0.1 Durable payment state and idempotency

_(implemented 2026-12-06: `stellar/payment-store.ts` — SQLite/WAL, synchronous
FULL, 0600, single-writer heartbeat; wired into `paydlux_buy` via
`PAYDLUX_STATE_DB`. Tests: `payment-store-check.ts` (28 adversarial cases,
incl. a real SIGKILL crash) and `payment-store-e2e-check.ts` (a real MCP
server boots against a dead process's store, recovers the parked approval,
polling works after reboot, path substitution still refused) — both in CI._

- [x] Introduce a `PaymentStore` abstraction.
- [x] Persist payment IDs, handles, exact status URLs, transaction hashes, state transitions and idempotency keys.
- [x] Persist reservations and approval decisions.
- [x] Recover pending and `UNKNOWN` payments on startup.
- [x] Refuse duplicate idempotency keys with conflicting request payloads.
- [x] Reconcile before retrying an ambiguous transaction submission.
  (0.1.34: `sub()`/`submitEnvelope` probe our own tx hash on the ledger
  before any resubmit — applied=settled, applied-failed=honest error,
  unseen=one clean retry. A gateway timeout is never a verdict.)
      (`UNKNOWN` is modelled as non-terminal and holds its reservation; the
      reconciliation engine that fills it in is scheduled work, P1.3.)
- [x] Add crash/restart tests at every transition. (clean close, SIGKILL,
      reopen-and-replay; the UNKNOWN transition is tested at state level.)

**Acceptance:** Restarting any customer-operated process does not lose a pending approval or create a duplicate payment. — **met for the single-instance mode; see tests above.**

### P0.2 Atomic spending reservations — COMPLETE 2026-12-07

- [x] Budget identity: the reservation book keys on `(funding account,
  UTC-day)` (`ReservationBook.dayKey`); asset identity is enforced where the
  money actually is — every `spentTodayFor` ledger scan filters by
  `assetMatches`, and the token is pinned per process by the vault config,
  so a reservation and the ledger total it guards can never speak different
  assets.
- [x] Reserve before anything moves: in-process `tryReserve` runs
  synchronously after the last await (no interleave), and the durable
  `PaymentStore.beginBuy` is a SQLite `BEGIN IMMEDIATE` insert of payment +
  reservation as one transaction — payment and reservation land together or
  not at all, across crashes and processes alike. The COMPARISON that decides
  the reservation, however, reads the in-process `ReservationBook`, so the
  budget guarantee is a SINGLE-INSTANCE guarantee (enforced by the store's
  writer lock), not a cross-process atomic compare-and-reserve. Multi-process
  sellers would need the budget check itself inside the SQLite transaction;
  until that exists, no one may claim it. (Corrected 2026-12-07 after external
  review called the original wording an overstatement — it was right.)
- [x] Approval-pending and ambiguous payments KEEP their reservation:
  parked (`AWAITING_APPROVAL`) rows carry `expires_at = NULL` — no expiry
  until a human decides — and `UNKNOWN` (200-but-no-tx) holds until the
  ledger reconcile resolves it. Releasing a pending approval is how double
  spends are born.
- [x] Release only on `FAILED_DEFINITIVE` (or a denial/cancel that lands
  there); every other outcome keeps the budget held.
- [x] The handoff is one-directional: `CONFIRMED` requires a `tx_hash` in
  the same guarded transition, and the reservation is released only after —
  from that moment the ledger scan (which now counts the settled payment)
  owns the number. No window counts it twice, none drops it.
- [x] Cross-process locking for the supported single host: the store holds
  a writer heartbeat (`meta.writer` + live-pid probe); a second live process
  on the same file is REFUSED, and a crashed writer's heartbeat is taken
  over as recovery. WAL + `busy_timeout` serialise readers meanwhile.
- [x] Multi-instance is NOT advertised — the refusal message itself points
  at the shared-transactional-backend work (PRODUCTION-SPEC §10).

**Acceptance met:** concurrency is covered at both layers (sync in-process
CAS + SQLite immediate transaction), delayed approvals hold durable budget,
escrow creates count as locks (`includeEscrowCreates`), and the buyer's
out-of-band account is folded into the same day-count (PDX-11). Proven by
payment-store rounds incl. (16) live reconcile, and mcp-check idempotency/
budget suites.

### P0.3 Complete Stellar accounting — COMPLETE 2026-12-07

- [x] Operation inventory that can reduce funds or create a lock: payment,
  path_payment_strict_send/receive (GIVEN = `source_amount`), clawback,
  create_claimable_balance (lock), account_merge.
- [x] Captured Horizon schemas: `stellar/cap_path_payment.json`,
  `cap_path_payment_receive.json`, `cap_account_merge.json` (mainnet, read-only)
  and `cap_clawback_testnet.json` (a clawback we caused on testnet and read
  back). Tests parse these files VERBATIM — invented field names now contribute
  ZERO, so the fixture can no longer lie (spend-account-check round 6).
- [x] The funding account is the one counted (vault address flows through).
- [x] Pagination back to UTC midnight, fail-closed on any Horizon error;
  incomplete history = refusal to buy, never zero.
- [x] Escrow create = lock (counted while live), claim = money arriving
  (not subtracted: a refund of a counted lock stays counted), refund →
  clawback counts as spend (conservative, matches the ledger's view of the
  balance); fee stroops are outside the token budget (they never touch the
  token being metered).
- [x] account_merge: a token balance cannot be merged (protocol), so it
  contributes zero; a merge inside a NATIVE (XLM) budget is an uncountable
  sweep → the budget REFUSES to answer (fail closed).
- [x] Reconciliation engine `reconcileStore()`: SUBMITTED/UNKNOWN rows with a
  tx hash are resolved ONLY by the ledger; absence (404/error) changes nothing
  — holds never release on silence. Runs at MCP boot + hourly; proof also
  releases the durable hold (`releaseForPayment`).

**Acceptance met:** fixture suite from real Horizon captures + live read-only
Horizon (the clawback tx is immutable testnet history) agree on the same
spend totals in spend-account-check and payment-store-check (16).

### P0.4 Strict policy validation — COMPLETE 2026-12-07

- [x] `policyFaults()` is ONE function and is the single source of truth:
  the constructor runs it at BOOT (a fault refuses to start) and `check()`
  runs it at the PURCHASE BOUNDARY (a fault returns
  `rule:"policy_integrity"`, so a policy that was poked after boot cannot
  buy). The two halves cannot drift — there is nothing to drift between.
- [x] NaN, ±Infinity, strings (INCLUDING `"5"` — a quoted number is a string,
  not a limit), booleans, null, arrays, negatives, zero and contradictory
  bounds (escrow min > max, non-integer maxLiveMandates) all fault, at every
  level including nested category numbers and escrow fields.
- [x] Unknown top-level fields fault at boot and are dropped by update() —
  an invented limit name is a typo, and a typo that reads as "absent" is how
  a limit disappears.
- [x] Categories can only TIGHTEN, everywhere: boot refuses a category number
  above the base; update() stores anything at-or-above base as `undefined`
  (= inherit the base live), so a loose bucket is un-expressible AND a
  category never fossilises as an absolute the base later silently
  downgrades. A bag that is not an object is a fault, not an empty rebuild —
  the fuzzer found `{categories: 42}` and `{escrow: [1]}` used to boot, and
  an array-shaped escrow passed at the boundary.
- [x] update() stays value-level SANITIZE (a live push must not kill a
  running seller) but is now strict per value: a non-strict number is a
  no-op — it cannot rewrite 10 into `"5"`.
- [x] Property fuzz in policy-check (seeded, deterministic, payloads printed
  on failure): 400 boot configs — all 400 refuse, message names the field;
  84 boundary corruptions — all 84 refuse, and a vouchable policy still
  answers ok (the guard is not "always no"); a 400-push update storm —
  no ceiling loosens, no category outlives the base, the categorised seller
  stays mapped; malformed-but-well-shaped category replacements — the base
  always still binds.

**Acceptance met:** any invalid or ambiguous policy stops buying mode at
boot, and any policy made invalid afterwards stops it at the boundary.
policy-check 52/52; typecheck, build, forge 185/185, mcp-check,
escrow suites, xss, desk-app, store e2e all green.

### P0.5 On-chain vault verification and key isolation — COMPLETE 2026-12-07

- [x] `verifyVaultShape()` (vault.ts) audits the on-chain account against
  the config: exact signer identities AND exact weights, thresholds, the
  master-never-reaches-a-threshold rule, and the token trustline. The
  NETWORK is bound structurally — the account is loaded from the Horizon
  URL of the configured network, so an address from the other network does
  not exist there and the boot refuses. A mandate envelope built for the
  wrong network fails its signature against the wrong passphrase at
  submit — both directions refuse.
- [x] Unexpected signers are a hard fault — at weight 0 as well as weight
  1 ("we do not vouch for a co-signer we cannot name") — and the MCP server
  in BUY mode exits before registering a single tool: `REFUSING to start —
  the on-chain vault does not match the config`. The config file may ADAPT
  the expectation to its custody shape (`vault_shape`: a 2-of-2 testnet
  fixture declares master 1) but can never LOWER the floor: thresholds
  ≥2/2/2, master below every threshold, ≤maxSigners named keys — checked
  before the chain is even asked, so a lying file cannot widen its own
  leash.
- [x] File permissions are one module now (`stellar/keyfile.ts`): one
  wording of the 0600 rule, used by every CLI vault read (6 sites), the
  agent-config loader, balances/donate-live/site-qr/fund-wallet helpers,
  the MCP loader (had its own, kept) and the payment store. Scripts that
  previously read vault seeds UNGUARDED (balances, donate-live,
  make-site-qr, make-fund-wallet) are now guarded — the audit found four.
- [x] Atomic writes everywhere seeds change hands: tmp file opened
  `O_CREAT|O_EXCL|O_NOFOLLOW` at 0600 (can only come out tighter), fsync,
  rename. The old `writeFileSync`+`chmod` left a window where a fresh key
  sat group-readable until chmod caught up, and a crash mid-write truncated
  the old file. Reads go through a no-follow fd: key files cannot be
  symlinks, TOCTOU-swapped, or rendered THROUGH a link.
- [x] Principal/approver seeds stay out of the agent runtime (unchanged
  from PDX-03, now proven by mcp-check): buy mode refuses legacy vault
  files containing human seeds outright; the agent-config shape carries
  public keys only.
- [x] The escrow/buyer key (`PAYDLUX_BUYER_SECRET`) is never a vault
  signer (`stellar/agent.ts` refuses to spend the agent key on escrow
  creates), lives in its own low-balance account, counts AGAINST the vault
  budget, and its rotation is in the runbook.
- [x] `docs/VAULT-ROTATION.md`: rotation (additive-then-drop, no lockout
  window), revocation (what to do when boot's `UNEXPECTED signer` alarm
  fires), recovery (why master-only recovery is deliberately unreachable
  while the running keys are healthy), cold-storage master as the only
  sound insurance, and the funder-key path.

Tests: `vault-shape-check` 20/20 (pure, adversarial — both caller shapes,
stranger-at-weight-0, thresholds as strings, missing numbers, wrong
issuer's USDC); `keyfile-check` 15/15 (five loose modes refused naming the
fix; 0600-exact atomic writes; symlink read refused, symlink write
impossible); mcp-check +3 boot tests (clean vault verifies on-chain
before any tool exists; wrong master-weight claim refused; floor-lowering
file refused pre-chain).

**Acceptance met:** buying mode cannot start on a vault whose network,
signers, weights, thresholds, trustline or file permissions are wrong —
each case is a refusal to boot, proven by spawn-level tests, and an agent
compromise sees only the agent key, only 0600 files, and only a vault it
cannot re-shape.

### P0.6 Independent transaction verification — COMPLETE 2026-12-08

- [x] Define the exact allowed Stellar operation set for each payment type.
- [x] Verify transaction source, network, sequence, time bounds, memo, asset/issuer, amount, destination, claimants and predicates.
- [x] Ensure the approver device decodes the exact bytes that are signed.
- [x] Reject extra or unknown operations.
- [x] Bind approval to the exact transaction hash and payment ID.

**Acceptance:** Changing any security-relevant transaction field after display invalidates approval/signing. — proven per case: `op-set-check` (15 checks), `phone-check` (re-spliced XDR, tampered QR, rival-amount signature), `submit-verdict-check` (forged binding), `portal-check` (live desk refuses wrong-kind signatures), `payment-store-check` (ledger money set).

**How each box is actually held.** One module, `stellar/op-set.ts`, states the
sets once: payment approvals allow exactly `[payment]`, escrow releases exactly
`[claimClaimableBalance]`, and the ledger side recognises `[payment,
path_payment_strict_receive]` as our money — clawback (the issuer seizing, not
us paying) and strict-send (the payee's received amount is unknown) left the
recognised set, and `payment-store-check` pins both refusals against fabricated
ops AND against a real forever-testnet clawback transaction. Before this, the
rule was stated three times with drift: the desk peeked only `operations[0]`
(a second operation hid behind a valid first one), the display checked only
the operation COUNT (one wrong-kind op rendered a plausible line and got
signed), and `submitApproved` — the last gate before the ledger — checked
kinds not at all. Now `verifyOpSet` runs at the phone display, at both desk
verifiers, and inside `submitApproved` before any submit: a double-signed
`accountMerge` of the vault carrying a self-consistent hash binding is refused
there, balance untouched (`op-set-check` step 4, live testnet).
Field-level verification (source, sequence, time bounds, memo, asset/issuer,
amount, destination) is carried by identity, not re-reading: the signed
transaction must hash to exactly the challenge the desk issued from the vault
account it loaded, decoded under the challenge's own network passphrase — a
changed field changes the hash, and every verifier refuses on hash. Claimants
and predicates are out of the allowed sets' reach by construction: a payment or
claim operation carries neither. The approver side decodes the XDR and renders
ONLY what it derives from the bytes (PDX-08's fix, `describeChallenge`), with
the supplied summary demoted to a cross-check that prints a loud drift warning;
the QR payload carries the hash and refuses tampered bytes before display
(`parseChallengeQr`, phone-check step 2). The approval↔payment-ID binding:
`rec.challenge.hash` is stored per payment ID at issue, enforced on the
signature, carried into `submitApproved` as the binding, into the store
(`result_json`/`tx_hash` on the payment row), and the payment ID travels in
the memo — the ledger-to-record correlation on the desk's own audit lines.
**Known, stated limits:** the legacy non-split path (`approve()` with both
seeds on one machine) has no challenge to bind to — it is dev mode, documented
as such in DEPLOYMENT; a buyer-side row without a hash is held, never
confirmed (P0.7). CI step: "one allowed operation set (P0.6)".

### P0.7 Settlement confirmation from the ledger — COMPLETE 2026-12-07

Closure of the second external review's findings (round 2, on 0.1.33): the
buyer side had not yet been told the law — nobody's word settles a payment.

- [x] `reconcileStore` no longer treats hash EXISTENCE as settlement. Proof
  is now: the transaction SUCCEEDED **and** its operations contain our money
  — from our account, this amount, this asset/issuer. A real-but-unrelated,
  wrong-amount, or failed transaction never confirms; inability to fetch the
  operations is a reason to hold, never to guess. Proven by four adversarial
  fake-ledger cases in `stellar/payment-store-check.ts` (16), and the
  forever-testnet fixture was rebuilt from the tx's REAL operations fetched
  live — a fixture that quotes the ledger cannot lie — plus the negative:
  the same real tx must not confirm an amount it does not contain.
- [x] The buy path never writes `CONFIRMED` from a seller-reported hash
  again: the claim lands in `SUBMITTED`, the ledger is asked immediately,
  and only matching proof settles the hold (`buy.settled` vs `buy.unverified`
  audit events). Approval-polling mirrors the rule (`decide(..., "SUBMITTED",
  claim)` → reconcile decides).
- [x] Crash-recovery completeness: startup re-seeds EVERY open reservation
  (`recoverOpen`), handle present or not — closing the window where a crash
  between `beginBuy` and `setHandle` erased a durable hold from the budget.
  Proven end-to-end: `payment-store-e2e-check.ts` writes a handle-less
  reservation, restarts the real MCP server, and demands it back.
- [x] Buy capability requires durable state: `paydlux mcp` REFUSES to expose
  buy tools without `PAYDLUX_STATE_DB`; `PAYDLUX_INSECURE_STATE=1` is the
  loud, explicit, unsupported opt-out. Asserted both ways in
  `stellar/mcp-check.ts` (8b).
- [x] The escrow receipt reports OUR submitted lock hash, not the seller's
  echo of it (`stellar/agent.ts`).

Not claimed closed: the full P0.6 approver-side byte binding above, and a
cross-process (multi-instance) budget compare — see the P0.2 correction.

## P1 — Required before broad production use

### P1.1 Network and remote data hardening — COMPLETE 2026-12-07

- [x] Enforce HTTPS for production remote requests. — `requireHttps` is the
  DEFAULT in net-guard: an http URL is refused before DNS, even to a public
  IP. The only doors are `allowPrivate` (a dev harness declaring its local
  seller) and an explicit greppable `requireHttps: false`; the buy path and
  MCP hint fetch both run with the floor on.
- [x] Revalidate redirect targets or disable redirects. — never followed:
  a 3xx is returned to the caller as an answer, transport call count proves
  it is never chased.
- [x] Enforce byte-based streaming response caps. — Buffers, real bytes,
  hard reject (never a silently truncated 200).
- [x] Apply explicit DNS, connect, TLS, header and body timeouts. — socket
  timeout covers connect+headers+idle; DNS now races an explicit deadline
  (timer kept ref'd — an unref'd timer let the process exit silently, found
  by the corpus); body cap destroys the stream at the limit.
- [x] Validate content types and response schemas. — `json()` refuses a
  declared non-JSON content-type ("a 200 of HTML is not an answer");
  undeclared still parses (real x402 headers omit it).
- [x] Ensure custom fetch injection cannot silently bypass production
  protections. — an injected fetch now prints a loud once-per-process
  warning naming exactly what it bypasses.
- [x] Run a maintained SSRF adversarial test corpus. — net-guard-check grew
  the P1.1 corpus: https floor on public hosts, allowPrivate+requireHttps
  interaction, hanging-resolver deadline, content-type gate all three ways,
  userinfo trickery (`https://***@…` judged by the HOST, never the badge);
  all refusal URLs moved to https so the floor cannot mask the IP checks
  (a false-green the new tests caught in the old suite). 41/41.

### P1.2 Approval portal and mobile hardening — COMPLETE 2026-12-07

- [x] Portal session/device revocation. — `stellar/caps.ts` registry behind
  `paydlux caps issue|list|revoke`: revoking a link kills it on the desk's
  NEXT request (read fresh per request, no restart — proven live by
  `portal-check.ts`). The signing half of a lost device is removed by
  rotating the vault's approver signer (VAULT-ROTATION.md); the portal half
  is `caps revoke`. DEPLOYMENT.md "Approval links" is the runbook.
- [x] Rotate portal capabilities; no long-lived shared links. — the old
  single eternal portalKey is now row `legacy` in the registry (auto-migrated
  on next `sell`, so nothing strands mid-rotation); new links are per-device,
  labelled, optionally self-expiring (`--ttl-days`, enforced at check time),
  and stored on disk ONLY as sha256 digests — the desk can verify a link
  without being able to mint one. Rotation is additive: issue, hand over,
  then revoke the old. 23/23 in `caps-check.ts`.
- [x] CSP / cookie flags / origin checks / CSRF / XSS review. — audited and
  pinned by `portal-check.ts` on the live server: CSP on EVERY response
  including the 403s (frame-ancestors 'none', script-src 'self'); cookie
  HttpOnly + Secure + SameSite=Strict + 12h Max-Age; Host pin + https
  redirect + HSTS; every money-moving POST behind `crossOriginGate`
  (cross-origin POST refuses with `cross_origin`); XSS corpus (xss-check,
  23) already CI-gated; secrets stay out of Referer via no-referrer.
- [x] Native secure storage as the preferred approver path. — already the
  design and behavior: the Keychain bridge "when present it WINS"
  (app.js:107 — ThisDeviceOnly, Face ID gated every sign); the browser
  IndexedDB non-extractable CryptoKey is the fallback, never both. ui-check
  pins the bridge path.
- [x] Test lost device, compromised device, app reinstall, key recovery. —
  lost: capability revoked live in portal-check (next request 403s) + other
  caps unaffected. compromised: approver-signer rotation (VAULT-ROTATION.md,
  the additive-then-drop runbook; chain refuses the old key at threshold).
  reinstall/key-recovery: key never left the device in split mode, so
  recovery = new device joins as signer under the 2/2/2 rules, then the old
  drops — the same rotation path, exercised by vault-shape-check's rules.
- [x] Audit all fields shown to the human against the exact XDR. —
  `phone-app/divergence-check.ts`: the approval summary is diffed field by
  field against the exact bytes the signer will hash (10/10, CI-gated), and
  desk-app-check drives the whole display→challenge→sign→submit path with
  the phone's own dependency-free decoder (90 checks).

_Review note 2026-12-07: P1.2 closed with the capability registry (caps.ts + portal-check live suite); the native Keychain preference and XDR-divergence audit were pre-existing and are now explicitly pinned as the answers to their boxes._

### P1.3 Operational resilience — COMPLETE 2026-12-07

- [x] Structured redacted audit logs and correlation IDs. — `stellar/audit.ts`:
  one JSON line per money decision (`buy.attempt/refused/reserved/duplicate/
  parked/settled/failed`, `stop.active`, `alert.*`), `corr` = payment id so one
  purchase is one grep. Redaction is structural, not a promise: seeds and raw
  hex keys masked by SHAPE, credentials by FIELD NAME, public keys and tx
  hashes kept (the hash exemption must be WHOLE — a half-applied mask shredded
  a tx hash from the inside, caught by audit-check).
- [x] Reconciliation worker and discrepancy alerts. — boot + hourly
  `reconcileStore` (P0.3); a failed pass is now `ALERT — ledger reconciliation
  failed` + `alert.reconcile_failed`, never a swallowed `.catch(() => {})`.
- [x] Alerts for stale approvals, failed ledger scans, unexpected signer
  changes. — parked >24h alerts once per payment (store `agedParked`);
  reconciliation failures alert; `collectVaultFaults` (extracted from the P0.5
  boot gate) re-runs hourly and ALERTS the exact faults if the on-chain vault
  drifted after boot.
- [x] Independent emergency stop. — `stellar/stop.ts`: `touch <config>.STOP`
  (or `stop_file` / `PAYDLUX_STOP_FILE`) and every new buy is refused at the
  handler entry AND again at signing-time authorize — the seller is never even
  contacted. Fail-closed on stat errors; reason names the file to remove;
  parked approvals stay decidable. Proven end-to-end in payment-store-e2e
  (touch→refuse→audit line→remove→resume).
- [x] Test backups, restore, upgrades, rollback, key rotation. —
  `store-backup-check.ts`: clean close leaves one plain file (no WAL), and a
  restored copy answers with the parked handle+status_url intact, honors
  idempotency for confirmed/parked buys, and still throws
  IdempotencyConflict on a substituted payload. Rotation: VAULT-ROTATION.md;
  upgrade/rollback recipe in DEPLOYMENT.md (pin versions; the pre-upgrade
  backup is the rollback artifact).
- [x] Document single-instance deployment + filesystem assumptions. —
  `docs/DEPLOYMENT.md`: one process per vault, local POSIX disk only (WAL +
  heartbeat lock make no NFS promises), why multi-instance budget safety is
  explicitly NOT claimed, the three greps that cover ops (`audit`/`ALERT`/
  `REFUSING`).

### P1.4 CI and release integrity

- [x] Typecheck, build, all deterministic unit/integration suites and package
  tests in CI. — `.github/workflows/ci.yml` now gates 25 steps: typecheck,
  `npm run build`, forge (185 tests), and every offline security suite
  (net-guard, escrow policy, probe, policy+fuzz, spend-account,
  escrow-gateway, payment-store, vault-shape, keyfile, audit+stop,
  store-backup, xss, xdr, desk-app, desk-split, app, ui, divergence) plus
  the fixture-vault MCP contract + durable-store e2e. Live-endpoint suites
  stay manual by design and the workflow header says so — no silent claims.
- [x] Dependency and secret scanning. — `supply-chain` job: `npm audit`
  HIGH on shipped deps blocks, CRITICAL anywhere blocks (a gate that cries
  wolf at low noise gets ignored, which is worse). Secret scan widened from
  seeds to PEM private-key blocks and provider key shapes (sk-/ghp_/xox/xai);
  verified locally it stays green on the git tree — the local untracked
  real-vault files are gitignored and never in a CI checkout.
- [x] Fuzz/property-based tests for policy, XDR, URLs, external schemas. —
  `policy-check` (P0.4 deterministic-seed fuzz), the net-guard corpus (URLs,
  SSRF, https floor), `xdr-check` (real captured XDR) and the MCP contract
  (external schemas, per run) are all CI steps now.
- [x] Multi-process concurrency + fault injection. — already proven in
  `payment-store-check.ts`, now gated in CI: second LIVE writer on the same
  file REFUSED; dead writer's pid/heartbeat takeover; history survives
  someone else's crash; 0600 enforced at open.
- [x] Exact packed npm artifact, clean environment. — `pack` job:
  `npm pack` → `npm install -g` of that tarball → bin resolves and runs →
  library imports under the engines floor. What ships is what is tested.
- [x] Node engine requirement / CI runtime / docs aligned. — engines was a
  lying `>=20`; the store imports `node:sqlite` (exists from 22.5), so
  `package.json` pins `>=22.5.0`, CI runs 22.x LTS, DEPLOYMENT.md states
  the floor and the reason.
- [x] Release notes + preserved rollback artifact. — `docs/RELEASES.md`
  (0.1.32 entry; explicit "pre-0.1.32 is pre-production — never roll back
  onto a live store"; the rollback procedure). The `pack` job uploads the
  tested tarball as a 90-day artifact — the exact bytes, per version.

### P1.5 Independent security review

- [ ] Commission an external review of the Stellar vault, policy, reservations, escrow, portal and mobile signing paths.
- [ ] Include a threat-led penetration test of MCP and public endpoints.
- [ ] Resolve all Critical and High findings.
- [ ] Document risk acceptance for any remaining Medium findings.
- [ ] Re-test fixes independently.

## P2 — Product and ecosystem readiness

- [x] Publish a clear key responsibility and non-custodial architecture guide. — `docs/KEY-RESPONSIBILITY.md` (the four keys, what each can and cannot do, the operator's honest responsibility list, the lost-key table).
- [x] Publish limitations of escrow and delivery attestations. — `docs/LIMITATIONS.md` (attestation ≠ proof, the memo join, refund≠compensation, approval proves bytes not outcomes, external dependencies; each section ends with what to actually do).
- [x] Add customer-facing transaction export and audit evidence. — `paydlux export [--verify]`: every payment row with OUR claim and the LEDGER's answer as separate columns, explorer links, 0600 outputs, strict read-only (a live seller keeps its writer lock — proven), overwrite refused. Suite `export-check` (19) in CI, incl. the real forever-testnet clawback tx verdicting `ON_LEDGER_NOT_OUR_MONEY` exactly per P0.6 doctrine.
- [x] Add merchant identity and allowlist management UX. — owner decision 2026-12-08: **domain-bound identity, no KYC** (`docs/MERCHANT-ID.md` is the protocol + merchant how-to). `stellar/merchant-id.ts` defines the protocol (a file at `https://domain/.well-known/paydlux.json`, signed by the Stellar account over `paydlux-binding-v1|network|account|domain` — domain control proven by the account's own key, revocable by deleting a file, nothing stored about any human). `paydlux merchant bind|verify` produces and checks claims; the desk rules page verifies at map time and badges only what verified (`shop.example ✓ domain-verified` / `domain not verified`, banner on every failure mode); `policy.merchantBindings` is display metadata — spend decisions never read it, the ledger still decides money. Fetches ride the SSRF guard (https, pinned DNS, private targets refused). Suite `merchant-id-check` (30) in CI: replayed bindings (other domain, other network), post-signing tampering, swapped signatures, metadata-address refusal, oversized files. v1 states its honesty limits on screen: "domain-verified" never reads "trusted"; the phone approval screen keeps the bare address until a binding can be carried inside signed bytes (follow-on).
- [x] Establish vulnerability disclosure and security contact process. — `SECURITY.md`: two contacts, 3-day acknowledgement, scope ranked by drain-order, safe-harbor clause for good-faith testnet research, public post-mortems with reporter credit (three already published).
- [ ] Complete jurisdiction-specific legal/compliance review before commercial rollout. — needs a lawyer, not code; parked until commercial rollout is real. Round-7 legal review (2026-12-08, see `docs/SECURITY-REVIEW-BRIEF.md`) is the substitute for now: its doc-truth findings are fixed; its owner-side asks (Polish/EU perimeter opinion, terms + privacy, entity) are tracked here too.
- [ ] **Master-seed handoff in `setup`** (from the round-7 legal review, accepted 2026-12-08): setup creates the vault master, weights it 0, then discards the seed — so every documented recovery-via-master path is unreachable by default today. Fix: generate the master first, print the seed exactly once with write-it-down instructions and a confirm step (never into the vault file, never to a log), ship with a doc test asserting the promise ("setup shows the master seed once" — same class as the dist-check prompt tests). Until this ships, customer docs say the plain truth (they do since 2026-12-08).
- [x] Establish support, dispute and incident communication processes. — `docs/SUPPORT.md`: what support can honestly promise (never money-movement), disputes resolved by the escrow design itself (refund right; we attest, we never arbitrate), and the incident ladder (STOP first, revoke links, 1-business-day response, advisory wording, public close in SECURITY.md).

## Deferred — Option B and additional rails

These items are deliberately not part of the Option A release:

- [ ] Paydlux-hosted signing/custody architecture.
- [ ] Hosted customer account or pooled-funds model.
- [ ] Centralised multi-tenant payment database and tenant isolation.
- [ ] Dedicated custody threat model, key management and operational controls.
- [ ] Legal and regulatory analysis for hosted payment/custody services.
- [ ] XRPL production adapter and independent review.
- [ ] EVM production adapter, redesigned delivery proof and independent contract audit.

No deferred rail may be enabled in production merely because its prototype compiles or its local tests pass.

## Release gates

A release candidate is eligible for limited customer production only when:

1. All P0 tasks are complete and independently tested.
2. All PDLX-INV invariants in `PRODUCTION-SPEC.md` have evidence.
3. P1.1–P1.5 are complete or explicitly risk-accepted by the owner; external review has no unresolved Critical/High findings.
4. A customer-operated deployment has completed a restore and key-recovery drill.
5. A mainnet read-only reconciliation and controlled low-value canary have completed with documented limits and rollback.
6. Legal review and customer disclosures match the actual deployment and key-control model.
7. EVM and XRPL production routes remain disabled.

A successful demo, a green CI run or a successful mainnet transaction is not by itself a release gate.