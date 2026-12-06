# Security policy

Paydlux moves money. We treat that seriously, including when the report is
about us.

## Report a vulnerability

Email **founder@paydlux.com**. If you cannot reach that address, use
**support@paydlux.com**. Both land in the same inbox.

Please include:

- which part you are looking at — the Stellar SDK (`@paydlux/agent`), the
  approval portal, or the older EVM contracts in `contracts/`
- the version or commit
- steps to reproduce, ideally against Stellar **testnet**

We answer within 3 business days. We will tell you what we found and whether we
are fixing it, in plain language, even if the answer is "not a bug".

## What is and is not live

This matters, because a finding against one is not a finding against the other.

| Component | State |
|---|---|
| `stellar/` — SDK, gateway, vault, approval desk | working prototype; mainnet for the vault and escrow proofs, live demo on **testnet** |
| `contracts/` — Solidity `AgentVault.sol` | earlier EVM prototype, **not shipped**, kept for reference |
| Hosted service | none. There is no Paydlux server holding anyone's funds |

There is **no audit** of any of this. The vault and escrow paths have been run on
**mainnet** with the project's own small amounts (every one of them is public on the
ledger: <https://stellar.expert/explorer/public/account/GCJGF6DYZXC3MAYXWFFSJNVGSQYNYERRFPQKC4X24WNWHPQKZNUYVWUB>);
no third party's funds are held, and there is no
hosted service taking custody of anything.

## Scope we care about most

In rough order:

1. Anything that lets a payment be released without both required signatures
   (the vault is 2-of-2: agent key and human key).
2. Anything that lets a mandate be used outside its ceiling, budget, payee
   allowlist or expiry.
3. Anything that lets a consumed mandate or a settled payment be replayed.
4. Anything that lets the approval portal be reached or driven without its
   unguessable portal key.
5. Anything that lets the buyer's agent get executable markup into the approval
   page. The agent controls the request path and body that the human reads
   before approving, so script there runs on the page that authorises payments.
6. Key handling: how seeds are generated, stored, or logged.

## Key handling: what is fixed, and what is not

The original design gap was that the human approval key sat in the same process
as the seller's key, which made "2 of 2" a single point of failure. That is now
split, and the split is tested rather than asserted:

- `stellar/phone.ts` — the seller builds and signs the payment with their own
  half only, and sends it out unsigned by the human. The human's device signs
  offline and returns the signature. The approver seed never travels to the
  seller's machine.
- `stellar/phone-check.ts` — proves on live testnet that the seller alone cannot
  pay (`BAD_AUTH`), the phone alone cannot pay, a swapped transaction is refused
  before signing, and a signature stolen from one payment is rejected when
  pasted onto another.
- `stellar/desk-split-check.ts` and `stellar/e2e-phone.ts` — the approval desk
  runs with no approver key at all and still settles, and refuses a signature
  that belongs to a different payment.
- `phone-app/` — the approver is now a browser app the human opens on their own
  device. It ships its own transaction decoder instead of the SDK, and
  `phone-app/xdr-check.ts` proves that decoder is byte-exact with the official
  SDK on 32 cases. Anything it does not fully parse — path payments, account
  merges, signer changes, multi-operation transactions, fee-bump or v0
  envelopes, Soroban transactions — is refused rather than interpreted.
  `phone-app/desk-app-check.ts` drives the real app against the real desk over
  real HTTP on live testnet, including path traversal and a signature replayed
  onto a different payment.
- The key is imported into WebCrypto as **non-extractable**; only the
  `CryptoKey` object is persisted, never the seed, never a JWK. The app is
  served with `default-src 'none'; script-src 'self'; connect-src 'self'` and no
  inline script, so a script injected into the page can neither read the key nor
  send it anywhere.

## The approval page renders text the buyer controls

The portal shows the human what the agent asked for. `uri` is the request path
the agent sent and `body` is its request body — both stored verbatim and both
rendered on the one page that can authorise a payment. So both are escaped, on
the server (`esc()` in `stellar/portal.ts`) and again in the browser
(`portal-app/portal.js`, which re-renders from polled JSON).

This was a real hole, not a theoretical one: an agent requesting

    /x<img src=x onerror=...>

got that markup injected live into the approval page, same-origin, on the page
holding the portal key. A human clicking Approve on a page the agent can script
is not a human approving a payment. Fixed by escaping every field plus removing
inline handlers and inline script entirely, so the page's CSP is meaningful:

    default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self';
    frame-ancestors 'none'; base-uri 'none'; form-action 'self'

`stellar/xss-check.ts` (`npm run test:portal`) drives hostile paths and bodies
through a real gateway and a real desk, checks none of them survive as live
markup, evaluates the browser renderer directly, and asserts the clickjacking,
referrer and caching headers. It also asserts the two renderers agree — the page
loads server-rendered and is then replaced by the client renderer on each poll,
so anything the client omits vanishes from the human's screen a few seconds
after they act.

Still open, and worth reporting if you find it worse than described:

- The default development path (`DeskConfig.approver`) still accepts both seeds
  on one machine. It is kept for demos and is marked DEV ONLY; `--split` is the
  mode that reflects the real key model.
- The signing device is a browser tab, not a secure enclave. There is no
  biometric gate, no hardware attestation, and nothing proving the device that
  answers the desk is the intended one. Clearing site data loses the key (it can
  be re-imported from the seed; the seed itself is the thing to keep safe).
- The portal key is the only thing between the public internet and the ability
  to *request* a signature. It cannot spend anything by itself — spending still
  needs the approver signature — but a leaked portal key does expose pending
  requests and their amounts.
- The payload travels as text. It is integrity-checked by hash, but not
  confidential, and there is no channel binding between the desk and the device
  that answers it.
- ~~The desk is plain HTTP on a throwaway tunnel.~~ Closed: `story.ts --tls`
  serves the desk over `https://desk.paydlux.com` through a named Cloudflare
  tunnel, with a real certificate, HSTS, plain HTTP 301'd away, the desk bound to
  `127.0.0.1` only, and a `Host` pin so the local port cannot be driven directly
  to skip TLS. `stellar/tls-check.ts` asserts all of it. A desk configured with a
  public hostname also refuses to start without a portal key.
  Still open on that path: the portal key travels in the URL of the link the
  human opens, so it lands in browser history and in any proxy log that sees the
  request line. `Referrer-Policy: no-referrer` and `frame-ancestors 'none'` keep
  it out of third-party `Referer` headers and stop another site framing the
  Approve button, and the desk sets an `HttpOnly; SameSite=Strict; Secure`
  cookie so subsequent requests do not need it in the URL. It is still in the
  history of the device that opened the link. Rotating it per session limits the
  damage; it still cannot spend anything by itself.

## The rules page edits the ceilings that gate money (`/rules`)

The desk now has a page where the owner edits their own spending rules: per-payment
ceiling, daily budget, seller allow/deny list, and named transaction categories with
their own ceilings. That is a form which changes what the human is *asked* to approve,
so it is treated as a money route, not a settings page.

Three properties hold it, all asserted in `stellar/policy-check.ts`
(`npm run test:policy`):

- **Key-gated.** `/rules` requires the same unguessable portal key as `/approve`.
  Without it: 403, no information about whether the route exists.
- **Same-origin-gated.** The same cross-origin POST hole that once let another page
  approve a payment would also let another page raise your daily budget. `/rules`
  shares `/approve`'s `Origin` + `Sec-Fetch-Site` gate, so a form posted from another
  site is refused before the fields are read.
- **A category can only tighten the mandate, never widen it.** Category ceilings are
  checked *after* the base ceilings, so a category limit above the base limit is inert
  by construction. The per-payment ceiling that actually binds is the one baked into
  the mandate's transaction hash; raising it in the form changes a number this file
  counts, and the ledger still refuses above the mandate amount.

Input handling: category names are reduced to `[a-z0-9_-]` before storage, seller
lists accept only `G…` account ids, and a blank or negative number falls back to the
**previous** value rather than a default — so a malformed edit is a no-op instead of a
silent loosening. Deleting a category also deletes its wallet mappings, so no wallet
keeps an invisible ceiling.

What this does *not* do: the rules never approve anything. They decide what the human
is offered. Every payment still needs the human's signature and the vault's 2-of-2.

## Another page could approve a payment (`<0.1.7`)

Found by our own onboarding audit: we installed `@paydlux/agent` into an empty
directory, wrote a seller from nothing but the published README, and tried to
break it the way a stranger would.

`POST /approve/<id>` accepted any origin. A cross-origin `fetch` `POST` with no
custom headers is a CORS *simple request*, so the browser sends it with no
preflight: the hostile page never sees the reply, but the approval happens
anyway. Reproduced in a real browser against a desk started exactly as the
README describes (no `portalKey`):

| | before the click | after |
|---|---|---|
| payment | `pending` | `settled`, on-chain |
| payee token balance | `0.0000000` | `1.0000000` |

One button on a page on another port moved the money. DNS rebinding reaches the
same loopback port from a remote origin, so "it only listens on 127.0.0.1" was
not a defence.

Fixed in `0.1.7`: the mutating routes (`/approve`, `/deny`, `/signed`) now
require `Origin` to name the desk's own host and `Sec-Fetch-Site` to be
`same-origin` or `none`. `stellar/xss-check.ts` asserts both, plus that the
portal's own actions still work. Verified again in a browser: the same attack
against `0.1.7` leaves the payment `pending` and the payee at zero.

A desk configured with a `portalKey` was never exposed — the key gate 403s the
request first, and the cookie is `SameSite=Strict`. The problem was that the
**default** path has no key and the README never mentioned one. `0.1.7` also
documents `portalKey`, `agentKeys` and `deskUrl`, and makes `agentKeys` a
config field instead of a hidden property.

If you are on `0.1.5` or earlier you also have the approval-page XSS described
above. Upgrade to `0.1.7`.

There is still **no audit** and **no real money**. Do not put real funds
anywhere near this.

## The EVM session path skipped the mandate's rules (`contracts/`, fixed)

Reported by **blacklitosphere88** (GitHub issue #1, then email). Real, and
confirmed by a Foundry proof before anything was changed.

`AgentVault.sol` had two doors into the same budget. `settle()` checked the
mandate's rules. `openSession()` + `charge()` re-implemented the spend path and
dropped them. An agent holding only the AGENT key — exactly the compromised
agent the contract's own docstring promises to contain — could:

| The principal configured | On the session path |
|---|---|
| payee allowlist (`payeeRoot`) | ignored — drain to any address, including the agent's own |
| human approval on every payment (`requiresApproval`) | ignored — no approver signature needed |
| per-call ceiling (`perCallMax`) | ignored — one `charge()` moved the whole budget |
| expiry / revocation | ignored at open, and an open session kept paying after |

Only the daily and total budgets held, because both paths route through
`_debit()`. So the two guarantees that matter most — "only my approved sellers"
and "a human signs every payment" — protected against nothing for the actor they
exist to contain. The tests missed it because every session test used a mandate
with an empty allowlist and no approval policy, so the gap had no test that
could see it.

Fixed by making the session path enforce the same policy: the allowlist is
checked at `openSession()` (the payee is fixed for the session's life, so one
check covers every later deduction), `perCallMax` is checked per `charge()`, and
the mandate window plus revocation are checked on both calls. A mandate that
requires a human over every payment now refuses sessions outright rather than
silently downgrading the policy — one signature paying many times is the
opposite of a human signing each intent.

`openSession()` gained a `payeeProof` argument, so its signature changed. That
breaks any caller written against the old ABI. Nothing shipped calls it: the
Stellar path never had sessions, and the EVM SDK only mirrors the (unchanged)
EIP-712 types. `sdk/abi/AgentVault.json` is regenerated.

`contracts/test/SessionPolicy.t.sol` is the regression suite: 11 tests, one per
bypass, each asserting the refusal, plus two proving an allowlisted payee can
still stream — the fix must not quietly kill the feature it is guarding.

## A revoked mandate could be put back (`contracts/`, fixed)

Reported by **Kupia** (sales@kupia.io).

`registerMandate()` guarded with `if (mandates[id].active) revert AlreadyUsed()`. The mandate
id is a hash of the mandate's own parameters, so `revokeMandate()` left an *inactive* slot at
that same id — and the principal's signature over that digest stays valid forever. Anyone
holding the signature could re-register the revoked mandate exactly as it was: the agent, or
anyone who read the signature off the registration transaction, which is public. Revocation was
advice, not a control.

Fixed by making a mandate id spent forever: `mandateSeen` is set at registration and never
cleared. Resuming requires a new nonce, which is what makes the revocation mean something — the
old id can never come back. `contracts/test/MandateRevocation.t.sol` covers the replay, the
case that must keep working (a new nonce after a revocation), and that a registration failing on
a bad signature does not burn an id.

The Stellar path is not affected: there the mandate is a pre-authorised transaction hash held as
a *signer*, and revoking removes the signer. There is no id to re-register.

There is still **no audit** and **no real money** in the EVM prototype.

## A batch leaf could be claimed again and again (`contracts/`, fixed)

Reported by **Lars** ([@Larslllllll](https://github.com/Larslllllll)), then 14, who read
the source and wrote to `founder@paydlux.com` per this policy. Confirmed against the
code, and reproduced in Foundry, before anything was changed.

`publishBatch()` burns the publisher's ACT for the batch total and stores only an
aggregate `claimed`. `claimBatch()` checked that the leaf opened to the published root
and that `claimed + amount <= total`. Nothing recorded that *this* leaf had been spent.
So one valid leaf+proof was spendable once per call, until the batch total ran out.

The report's own scenario, now a test:

| | |
|---|---|
| principal deposits | 100 USDC, publishes a batch of two 50-ACT leaves |
| leaves | attacker 50, honest payee 50 |
| attacker submits their leaf+proof | twice |
| ACT minted to the attacker | 100 (entitled to 50) |
| honest payee then claims | `BatchNotLive` — the batch closed at `claimed == total` |
| attacker withdraws | 100 USDC, i.e. 50 of someone else's entitlement |

Fixed by marking the leaf spent before anything is minted: `_claimedLeaves[batchId][leaf]`
is checked and set ahead of the `credit.mint()`. It is keyed by the leaf hash
(`hash(leafIndex, payee, amount)`) rather than by `leafIndex`, so the check is exact
whatever index convention the publisher used — a tree with reused indexes cannot slip a
second claim through, and a sparse-index tree still claims normally.

Two guards came with it. `leafIndex` must be inside the published tree
(`LeafOutOfRange`), and `publishBatch` refuses to overwrite an id that already exists
(`BatchExists`): the batch id is `hash(root, leafCount, total, block.timestamp)`, so the
same parameters in the same block collided and would have reset a live batch's claimed
accounting while its first publisher's ACT stayed burned.

Cost: one extra storage write per claim, 72,991 → 95,698 gas. `sdk/economics.ts` is
updated. Re-measuring it turned up a second, unrelated error in that table: `claim_batch`
held 32,079, which is the gas-report *minimum* — the reverted `BadProof` call — not the
cost of a claim that works. The table now records successful calls.

`contracts/test/AgentVault.t.sol` gained `test_batch_claim_replay_rejected` (the report's
exact two-recipient case: replay refused, honest payee still paid, attacker capped at
their own leaf) and `test_batch_leaf_index_and_id_guards`. Both fail with the spent-leaf
write removed, so they test the fix rather than the shape of the code.

`claimBatch`'s signature is unchanged, so no existing caller breaks.
`sdk/abi/AgentVault.json` is regenerated: it adds `isLeafClaimed` and the three new errors.

The Stellar path has no Merkle batch claim, so it was never exposed to this. And the
reporter's own caveat stands: this EVM prototype is not shipped and holds no real money.

## A matured escrow could be clawed back (`contracts/`, fixed)

Reported by **KupiaSec** (sales at kupia.io), as a follow-up to their earlier mandate-id report.
Confirmed against the code and reproduced in Foundry before anything was changed.

`refund()` is the principal's dispute door into an escrow, and its docstring said "before it
matures" — but nothing checked `releaseAfter`. The moment the delivery window lapsed, which is
exactly when the payee's money becomes claimable under delivery-or-lapse, the principal could
still refund the escrow to themselves and beat anyone's `releaseExpired()` to it. The payee's
claim is a public transaction, so a principal watching the mempool always wins that race: the
payee delivers, the window lapses, the payee still gets zero. A lock with no time check — the
pattern behind this month's DxSale drain, scored against our code by their hackwatch scan.

| | |
|---|---|
| escrow for 4 USDC, 1-day window | matures |
| principal calls `refund()` | succeeded — money back to the principal |
| payee calls `releaseExpired()` | `EscrowNotLive` — the entitlement was gone |

Fixed by enforcing the "before": at `releaseAfter` and later, `refund()` reverts
`EscrowMatured` for everyone including the owner. Nothing is trapped by this —
`releaseExpired()` is permissionless, so a matured escrow always ends up with the payee; only
the destination could be wrong before. The same scan flagged `setFee` and `setFeeRecipient`
applying inside one transaction, so a leaked owner key could take up to 10% of every later
payment, invisibly. Both now go through a 48-hour queue: the setters queue the new parameters
(loud `FeeQueued` event), nothing changes until anyone calls `applyFeeChange()` after the
delay, and every payment inside the window settles at the old rate. `setPaused()` stays
instant on purpose — a circuit breaker that waits 48 hours is not a circuit breaker — and
`withdraw()` has never been gated by anything an admin can flip, so a stolen key was never a
withdrawal freeze either.

`contracts/test/EscrowMaturity.t.sol` covers both: the clawback refused at maturity with the
payee still paid afterwards, the owner as a second door, the dispute path one second before
maturity, the leaked key queuing 10% to the attacker and taking nothing, apply-before-delay
refused, the queued pair landing together, and pause staying instant. The refund tests fail
with the `EscrowMatured` line removed.

Cost: one `TIMESTAMP` compare per `refund()` call. Nothing in the payment hot path changed:
the queued parameters are new storage appended after the old, so `settle()` reads exactly what
it read before, and `sdk/economics.ts` is untouched. ABI artifact regenerated: adds
`queueFeeChange`/`applyFeeChange`/`FEE_DELAY`, the queue views, two events and three errors;
replaces `FeeUpdated` with `FeeQueued`/`FeeApplied`. Nothing shipped called `setFee` or
`setFeeRecipient` — the SDK never emitted them and no EVM deployment holds funds.

The Stellar path was never exposed: there the escrow is a native claimable balance whose claim
predicate carries the timer on-chain, and `refundEscrow()` refuses once the window has closed
(`stellar/escrow.ts`, proven by `npm run test:escrow`). The shipped design enforces on the
ledger what this EVM prototype had left as a docstring.

## A signed session charge could be replayed until the ceiling (`contracts/`, fixed)

Third report from **KupiaSec** (sales at kupia.io) — this one aimed at `charge()`, the same
file their refund fix lives in. Confirmed against the code and reproduced in Foundry (a
proof-of-bug test that asserted the double-payment succeeding) before anything was changed.

`charge()` put a nonce and a validity window into the signed digest and then never looked at
them again. Every other signed door in the contract had learned this lesson — `openSession()`
records its nonce in `sessionNonceUsed`, `settle()` has `intentUsed`, both escrow doors are
one-shot `live` flags — but `charge()` verified the agent signature and paid, paid, paid: the
same claim, byte for byte, as many times as the session ceiling allowed. That is the DxSale
`unlockToken()` pattern (never decremented `lockedAmount`, drained the locker in 250
identical calls), scored against our code by their hackwatch scan.

| | |
|---|---|
| session ceiling 20, one 5-unit claim signed | payee legitimately served once |
| same claim replayed | succeeded — `s.charged` just grew |
| replayed to 4 units over | every intermediate replay paid; the ceiling stopped it, not the nonce |

Two facts bound the blast radius, and neither is a reason to leave it: the replay needs a
genuine agent signature (it cannot be forged, and it can only ever pay the session's
allowlisted `s.payee`), and it cannot exceed the session ceiling or the mandate's total
budget — the budgets were enforced, they were just finishable early by whoever held one
published claim. Watch the payee's stream, copy one claim, replay it: a 5-unit call becomes
the whole session.

Fixed with the spent-set the file already uses twice: `chargeNonceUsed` keyed by
`keccak256(abi.encodePacked("charge", sessionId, nonce))`, checked after the signature check
so an unauthorized caller cannot burn an agent nonce, and set before any state change.
`test_charge_replay_rejected` replays the exact claim and asserts `AlreadyUsed` and that no
money moved; `test_charge_replay_is_per_session` keeps the feature intact — the same agent
nonce in two different sessions is two different claims, which is the whole point of
streaming. Both fail with the guard line removed.

Cost: 22,851 gas per sub-charge (measured `forge --gas-report` min, 120,342 → 143,193,
via-IR) — a cold SSTORE and its read, priced at roughly a hundred-millionth of a dollar on
Base at demo rates. `sdk/economics.ts` records it as `charge_nonce_guard`. ABI artifact
regenerated: adds the `chargeNonceUsed(bytes32)` getter, additive only.

As the reporters honestly flagged, their scan cannot see deployment state, so it is stated
here: no EVM deployment of this contract holds funds, and the production rails are Stellar
2-of-2 vaults, where the session concept does not exist — each payment is a discrete
ledger transaction. The EVM path is a prototype; this fix makes the prototype as honest as
the ledger it stands in for.

## A whole-repo review the owner ran with ChatGPT (Dec 2026) — nine findings, nine responses

Not an inbound report — the founder pasted the repo into ChatGPT and asked for a
full audit, then handed us the transcript. It read the public source only: it
could not clone, could not run `forge`, could not install dependencies, and it
said so. Every finding below was re-verified against our code before anything
changed; the severity judgments are ours. Credit where the pattern was the
reporter's: all of it.

The headline finding was real and is fixed. Everything else was worth doing.

### The buyer signed the seller's escrow terms (`stellar/agent.ts`, fixed — was Critical)

The escrow route is the one mode where the buyer keeps the power: the money sits
in a claimable balance the buyer can reclaim until the release timer, and the
seller can claim only after it. The old buyer agent computed that timer from the
seller's own 402 header:

```
const releaseSeconds = Number(reqs.escrow?.releaseSeconds ?? 3600);
```

A seller could answer with `releaseSeconds: 0` (or negative — `Number()` accepts
that too, and a missing field silently defaulted to an hour). The buyer would
sign a balance whose refund predicate was already expired on arrival: the seller
claims it immediately, no delivery, no refund. The amount, the vault address,
and the asset came from the same untrusted header, unbounded. The seller-side
`verifyEscrow()` hardening did not help — it runs on the money after the buyer
has already locked it.

Fix: `reviewSellerEscrowTerms()` in `stellar/escrow.ts` runs inside the SDK
buyer path before any signature, against a buyer-side policy. The seller must
*state* a release window — no silent default — and it must be inside the
buyer's floor and cap (60s … 7 days by default, same 60s floor the seller's own
gateway CLI enforces on routes). Amount must be positive and inside the buyer's
ceiling; the vault address must be a valid account and on the buyer's allowlist
if one is set; an issued asset must name a valid issuer, and a token *named*
XLM but *issued* by someone is refused outright — that is not the ledger's
XLM. `Policy.escrow` carries the buyer's rules so the MCP server enforces the
same ceiling it already advertises.

Tests: `stellar/escrow-policy-check.ts` (`npm run test:sec`) drives the real
`PaydluxAgent.get` path against a scripted seller for every poisoned variant —
zero, negative, missing, non-numeric, ten-year windows, oversized amounts,
off-allowlist vaults, the impostor-XLM asset — asserting refusal before any
signature and exactly one network request. The well-formed deal still passes
the guard and reaches the ledger.

### The buyer could be pointed at internal addresses (`stellar/net-guard.ts`, fixed — High)

`PaydluxAgent.get` and the MCP `paydlux_payment_status` tool used plain
`fetch()` on seller-supplied URLs: a hostile seller or a prompt-injected agent
instruction could aim the buyer's machine at localhost, a private network, or a
cloud metadata address. The repo already had the right discipline in
`stellar/endpoint-probe.ts` (the reviewer said so) — the buying paths just never
used it. New `guardedFetch` is now the one HTTP client for these paths:
http(s) only, DNS resolved first, any private/internal answer refused,
connection pinned to the validated address via a lookup override (SNI and
certificate identity keep the real hostname), redirects returned as answers and
never chased. Loopback dev against a local gateway is an explicit opt-in
(`allowPrivateEndpoints`), not a default.

Tests: `stellar/net-guard-check.ts` — metadata address, RFC1918, link-local,
IPv6 loopback and unique-local literals, mixed DNS answers, non-http schemes,
the pin itself, and a real loopback server proving the opt-in works and a 302
is never followed.

### The MCP buying tool did not run the spending policy itself (`stellar/mcp.ts`, fixed — High)

`paydlux_check_payment` evaluated the policy; `paydlux_buy` did not. The safe
sequence lived in prompt instructions, and prompt instructions are not a
security boundary — an agent can call the buy tool first. Now every payment
path in the SDK carries an `authorize` hook that `paydlux_buy` wires to the
vault's own `PolicyEngine`, seeded from the ledger, evaluated against the price
in the seller's 402 *after* it arrives and *before* anything is signed, parked
or locked. Skipping `paydlux_check_payment` buys an agent nothing.

### Spending history had a silent ceiling (`stellar/mcp.ts`, fixed — Medium)

`spentTodayAll()` read at most 10 pages of 200 payment records and called
whatever it saw "today's total". An account above 2,000 payments in a day looked
under-budget. It now fails closed: if the scan cannot reach the start of the
day, it throws and the budget tools refuse to answer rather than undercount.
A wrong number that reads safe is worse than no number.

### The shared helper showed the summary, not the transaction (`stellar/phone.ts`, fixed — Medium)

`describeChallenge()` rendered the separately supplied `summary`, so a buggy
integration could show one payment and get another signed: the hash check in
`signChallenge()` proves the bytes are intact, not that the display matched
them. (The phone app's own decoder — which the reviewer also checked — was
already doing this right from the XDR; this was the shared TS helper.) The
render now decodes the XDR itself, demands exactly one operation, and treats
the summary only as a cross-check: any divergence prints as a warning naming
each disagreeing field. Tests in `stellar/phone-check.ts` tamper with both the
summary and the bytes and pin all three behaviours.

### The phone app briefly held an extractable copy of the human key (`phone-app/xdr.js`, fixed — Medium)

`importSecretSeedPair()` imported the seed a second time as an *extractable*
WebCrypto key, purely to read back its public half — and the exported JWK
carried the private scalar `d` along with it. The public half is now derived
by pure arithmetic (SHA-512, clamp, scalar × base point over the twisted
Edwards group, ~40 lines of BigInt): the seed is hashed, never exported, and
no key object in the file is ever extractable. Oracle: the pure derivation is
checked against `@stellar/stellar-sdk` on random seeds and pinned against the
known all-zero-seed public key in `phone-app/xdr-check.ts`.

### The buying tool advertised itself as non-destructive (`stellar/mcp.ts`, fixed — Medium)

`paydlux_buy` carried `destructiveHint: false` while being able to lock buyer
funds. MCP clients route on these hints. Now `destructiveHint: true`, and
`stellar/mcp-check.ts` fails if it is ever relaxed.

### The MCP process could read the human seeds (`stellar/cli.ts` + `stellar/mcp.ts`, fixed — High)

The README said only the agent key is read by the MCP server. The loader
disagreed: it parsed the whole vault file, principal and approver seeds
included, to derive their public keys — the seeds entered the process even
though nothing signs with them there. New command `paydlux agent-config
--file paydlux-vault.json` writes an agent-only config: agent seed plus
*public* keys for the human signers, nothing else, mode 0600. The MCP loader
prefers that shape (`pubkeys` present, no human seeds in the file at all).
On a fresh setup the buyer machine can now be handed a file that has no
human secret to leak. (Round two tightened this from a warning to a refusal —
see below.)

### The EVM escrow trusts the seller's word (`contracts/`, documented — High, not shipped)

`release()` accepts a delivery receipt signed by the payee — the party receiving
the money. Self-attestation, not proof. This is the unshipped EVM prototype; the
review itself recommended keeping it unshipped, and we agree, so the fix here is
a `TRUST-MODEL WARNING` comment at the function plus this record. Shipping the
EVM rails means replacing the release condition with buyer confirmation or an
independently verifiable delivery oracle. The Stellar rails are a different
mechanism — two claimants and a ledger predicate — and are unaffected.

### These checks ran on no machine but mine (DevOps, fixed)

No CI existed, and the review (correctly) refused to assume the suite passed.
`.github/workflows/ci.yml` now runs typecheck, `forge test`, and the offline
security suites on every push and pull request.

## Round two: the same auditor re-checked our fixes (Dec 2026)

The founder uploaded the post-fix tree back into the same ChatGPT thread and
asked "all should be fixed, what do you say now?" The verdict conceded the
critical items (escrow timer, policy bypass, pagination fail-closed, phone key,
CI) and found four things still open. Three were real defects in *our round-one
fixes themselves* — which is exactly why a second pass on the fixes is worth
doing. All four are now closed, with the auditor's own edge cases pinned as
regression tests.

### The SSRF guard we shipped had gaps of its own (High, fixed)

The re-auditor ran our classification logic directly and reproduced three
bypasses. We re-reproduced all three:

1. `fe80::/10` link-local was matched as the *text prefix* `fe8` — so
   `fe90::1`, `fea0::1`, `febf::1` walked straight through the guard. IPv6 is
   now parsed into numeric groups and judged with masks; the whole unassigned
   `fe00::/9` block (link-local, dead site-local, everything between) is
   refused, and so are the v6 shapes that can *encode* a private IPv4 —
   6to4 (`2002:7f00:1::` is 127.0.0.1 in a trenchcoat), NAT64 (`64:ff9b::…`),
   Teredo, discard-only `100::/64`, documentation `2001:db8::/32`, and
   IPv4-mapped forms in hex notation (`::ffff:7f00:1`). Unparseable IPv6 fails
   closed like an unresolvable name.
2. Missing IPv4 special-purpose ranges: `198.18.0.0/15` (benchmarking) and the
   TEST-NET / IETF-reserved blocks are now refused too.
3. The worst one was ours alone: the transport picked TLS by `port === 443`
   instead of by URL scheme. A seller endpoint at `https://host:8443` — legal,
   and what our own TLS tunnel docs suggest — would have been spoken to over
   **plain HTTP**. The scheme now decides the transport; the port only decides
   the `Host` header.

Regression tests: the auditor's exact reproduction set (`fe90::1`, `fea0::1`,
`febf::1`, benchmarking range, `https` on 8443) runs in `test:sec` and in CI,
plus public-address samples (Cloudflare/Google v6) that must *not* be blocked.

### The SDK was not the safe path; only the MCP was (High, fixed fail-closed)

`reviewSellerEscrowTerms` enforced the release window but treated every money
limit as optional — `escrowPolicy` could be left out entirely and a bare
`new PaydluxAgent(...)` would lock *any* amount a seller asked for. The MCP
wiring set the ceiling from the raw config file, where `maxPerPayment` is
allowed to be absent, meaning the MCP's own ceiling could silently evaporate.
Now: no `maxAmount`, no deal — the guard refuses with "refusing to lock money
with no number in mind", and the MCP takes its ceiling from the merged policy
(defaults included), not the raw file. A buyer who has not decided a ceiling
has not finished deciding to buy.

### Legacy seed files could still power a buying server (Medium, now refused)

Round one "warned" that the MCP was reading a file containing the owner's and
approver's signing seeds. Warnings get ignored; a second opinion said so,
correctly. A buying MCP server now **refuses to start** from a full vault file
and prints the one-line fix (`paydlux agent-config`). Read-only mode may still
use it — it cannot spend — and `--allow-legacy-vault` overrides for anyone who
has read the message. The refusal, the read-only allowance, and the override
are all asserted in `mcp-check`.

### The EVM prototype: agreed, still not shipped (documented, unchanged)

The re-audit confirmed our documentation and restated the condition: buyer
confirmation or an independent delivery oracle before any EVM deployment.
Nothing changed here; the rails are unshipped and stay that way.

### What we did not change

The auditor's remaining recommendations were process, not code: keep EVM
unshipped (agreed), get a clean CI run (done — the first run passed all eight
jobs), and get independent human security testing before third-party funds
(agreeing, and saying so publicly in our own disclosure above).

## Round three: the budget itself was the hole (Dec 2026)

Third pass on the same thread, prompted with "check again if you find something
else". The auditor conceded every round-2 item and then aimed at the money
invariant the previous rounds had left open: *an agent must not be able to
exceed the owner's total daily budget by splitting purchases, using escrow, or
racing itself.* Both new High findings were real. PDX-13's bypass — and the
small correctness issues — were real too.

### Escrow never touched the daily budget (PDX-11, High, fixed)

The daily budget was counted from the **vault's** payments only, but escrow
purchases are funded by the separate buyer account (`PAYDLUX_BUYER_SECRET`),
through claimable-balance creations the payment feed never even shows. An
agent with a buyer key could drain an unlimited amount through escrow while
the budget sat at zero. Spending is now counted **per funding account and
inclusive of escrow locks**: the buy check sums the vault's outflow AND the
buyer account's payments + `claimable_balance_created` operations. Money into
a lock counts the moment the lock is created, whether or not it is ever
claimed — a lock is money spent until it is provably not.

### Simultaneous buys doubled the budget (PDX-12, High, fixed)

The budget check read the ledger; the ledger only knows CONFIRMED money; two
purchases in the same instant both passed. Fixed with in-flight reservations:
the moment a check passes, the amount is booked against (account, UTC day) —
synchronously, so concurrent buys queue like a mutex (Node's single thread does
the rest). Failed buys release their booking instantly; a booked reservation
expires after the payment is certainly settled. The auditor asked for a test
proving 100 simultaneous purchases cannot exceed the budget — that exact test
is in `spend-account-check` and in CI. Scope is stated honestly: the book
guards one server process (one MCP server per vault is the deployment); the
ledger remains the ultimate authority.

### Policy values were compared, never validated (PDX-13, Medium, fixed)

`{"maxAmount": "invalid"}` poisoned the ceiling silently: `2.5 > "invalid"`
is `false`, so the guard compared money against garbage and saw no problem.
Every numeric escrow policy value (ceiling, both window bounds) must now be a
finite positive number or the review refuses with "refusing rather than
comparing money against garbage" — and an unsatisfiable `min > max` window
refuses too.

### The status tool could fetch any URL on earth (PDX-14, Medium, fixed)

`paydlux_payment_status` accepted whatever `status_url` the model typed. The
network guard kept it out of private space, but it was still a sanctioned
arbitrary-URL fetch tool. Status URLs are now bound to the purchase: an origin
becomes checkable only when `paydlux_buy` actually transacted with it.

### The small print (PDX-15/16/17, fixed)

The declared `maxBytes` guard option is now actually wired into the transport;
the `Host` header now carries non-default ports; CI gained the suites it was
missing — the spending-accounting suite, the escrow gateway end-to-end, and
the full MCP server contract (run against an ephemeral random-key fixture
vault, so CI needs no funded account and holds no secret).

### The auditor's verdict on this round, and ours

"Significant progress… would not yet certify the system for unrestricted
third-party funds." We agree and have said the same in our own disclosure;
the financial invariant the auditor named — *budget cannot be exceeded by
splitting, escrow, or simultaneity* — is now both enforced and pinned by test.

## Round four: our fix was wrong, and our test agreed with it (Dec 2026)

Fourth pass, same thread. The auditor compared our round-3 upload file by file
and found that the round-3 fix itself was built on an invented API — and that
our brand-new test suite agreed with the invention. Verdict line worth
framing: *"The ledger accounting test currently gives false confidence because
its mock does not reflect the real Horizon response."* Correct, and the most
expensive class of bug we have hit: code and test sharing the same fiction.

### Escrow accounting parsed a schema that does not exist (PDX-18, High, fixed)

`spentTodayFor` filtered operations on `claimable_balance_created`, `o.from`,
and summed `claimants[].amount`. Real Horizon answers `create_claimable_balance`,
`source_account`, and a **top-level** `amount` (claimants carry only a
destination and a predicate). Every field name was plausible and every one was
wrong — so real escrow creates were skipped entirely and the escrow budget
still read zero. The unit test passed because its mock used the same invented
names. Fixed by fetching genuine Horizon `create_claimable_balance` records —
one captured verbatim into `spend-account-check` from
`horizon.stellar.org/operations/282858179518791685`, plus a live end-to-end
run of the counter against mainnet — and pinning a negative test: the old
fictional field names must now contribute *zero*, which the test suite could
not distinguish before. The payments feed had the same family of bug
(`claimable_balance_claim` vs the real `claim_claimable_balance`), in both
`mcp.ts` and the seller-side `vault.ts` `paidToday` — dead branches in both,
removed so the code only claims the schemas it has seen.

New standing rule, from this finding: **an external schema is only known from a
captured response.** Mocks may script behaviour around a capture; they may not
define the field names.

### A parked approval gave its budget straight back (PDX-12 again, High, fixed)

The reservation release read `if (!res.ok) release`. But a payment waiting for
the human's approval is *deliberately* returned `ok:false` with a handle —
so every parked purchase freed its budget, and two parked approvals could ride
the same room to a double spend. The rule is now three-way, exported as
`keepReservation` and tested as a truth table: settled money keeps the
reservation (ledger takes over), **parked money keeps it** (denials free it at
TTL — minutes of over-tightening beat any under-counting), hard failures free
it instantly.

### "Any URL on a paid origin" was still a fetch-anything tool (PDX-14, Medium, fixed)

Round 3 bound status checks to the *origin* of any buy request. An origin is
not a grant: buy anything from a public host, then read any *other* path on it.
The map now holds exactly `(handle → status_url)` as issued by a real
`paydlux_buy`, and the status tool accepts that URL for that handle and nothing
else.

### The ledger snapshot accumulated instead of refreshing (PDX-19, Medium, fixed)

Every buy check seeds the policy from the ledger; `seedFromLedger` appended a
synthetic event each time, so one 10 XLM day became 20 XLM after two checks and
legitimate purchases died at a phantom budget. Seeds now *replace* the previous
snapshot (identified by its `payee: "ledger"` marker; genuine in-process
records survive), pinned by test: three seeds of 10 count as 10.

### What this round taught us about auditing

The auditor's method — diff the upload against the last one, then check the
fixes against external ground truth rather than against our own tests — found
in one pass what we could not see in our own green suite. That is the whole
argument for outside review, and the two High findings here were both in code
written *as a response to the previous audit*.

## Round five: the production-readiness reckoning (Dec 2026)

Fifth pass asked a different question — not "what is broken" but *"what has to
be done to be production-ready?"* The answer became
[`docs/PRODUCTION-READINESS.md`](docs/PRODUCTION-READINESS.md): hard release
gates instead of a subjective percentage, and the architectural choice the
whole list hangs on — **non-custodial Paydlux first** (users hold their own
keys; we supply policy, workflow, and verification), which is what the 2-of-2
vault already is, rather than hosted infrastructure we have no business
operating yet. Four items from that list were concrete defects in today's
code, so they got fixed and pinned in this commit rather than parked in the
roadmap:

- **§1.1 — parked approvals expired out of the budget.** The reservation TTL
  is five minutes; a human asleep for six was treated as a failure, freeing
  the money for a second purchase a later double approval would spend twice.
  Reservations now have a lifecycle: `park(handle)` holds the budget with no
  expiry until a definitive decision arrives, `decide(handle)` gives it a
  grace window (the ledger takes over counting an approval; a denial returns
  the budget shortly, never instantly, because settlement can trail the
  report). `paydlux_payment_status` drives the transition. The old
  round-4 rule (parked keeps its reservation) becomes a special case of the
  honest one: *a timeout is never a failure.*
- **§1.3 — `PolicyEngine.update()` validated numbers; the constructor did
  not.** A malformed limit loaded from the vault file at boot (`dailyBudget:
  "invalid"`) merged in silently. The constructor now REFUSES to build: bad
  numbers, bad allowlists, contradictory escrow windows, and unknown
  field-names (a typo'd limit reads as absent) all stop the service with a
  message naming the field. update() keeps sanitizing, because a live
  rule-push must not kill a running seller; boot has no such excuse.
- **§2.2 — the seller CLI's `loadVault()` comment promised it refused
  world-readable key files; the code never checked.** It now does, same rule
  as the MCP loader: mode bits readable by others → refuse, name the file,
  suggest `chmod 600`.
- **§4.1 — the network response cap counted JavaScript string length, not
  bytes.** A multibyte body fit more through the cap than it claimed (120
  UTF-8 bytes read as 60 "characters"), and per-chunk string concatenation
  corrupted characters that span chunk boundaries. The transport now
  accumulates Buffers, counts real bytes, decodes once, and REJECTS
  explicitly at the cap — a truncated body never arrives labelled 200. Pinned
  by a test server that writes one byte at a time.

The rest of the roadmap is true work, not bugfixes: durable reservations
(SQLite/Postgres), on-chain signer-config verification, escrow-key isolation
and rotation drills, restart-surviving payment state, per-operation-type
accounting fixtures, monitoring, and the human pen test. The gates and their
current pass/fail state are in the doc; the auditor's verdict stands as
written there — promising architecture, spending enforcement nearly closed,
operational resilience not yet established.

## Safe harbour

Research done in good faith against testnet, following this policy, is
authorised. We will not pursue legal action over it, and we will not ask you to
stop disclosing. We do not currently pay bounties — we are a prototype, not a
company with a budget — but we will credit you by name in release notes if you
want it.
