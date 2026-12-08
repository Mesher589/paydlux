# Limitations — escrow, delivery attestations, and what proof can mean

Customer-facing disclosure (P2). The escrow mechanics live in
`README.md → Escrow`; the residual-risk register is `docs/THREAT-MODEL.md §5`.
This page states, in plain words, **what the guarantees do not cover**. A
limitations page nobody reads is decoration; each section ends with what you
should actually do about it.

## 1. A delivery attestation is the seller's word, not independent proof

When a seller claims escrow early, they are asserting "I delivered". The
ledger can prove *that the assertion was made by that seller's keys* and *that
the money moved exactly as the escrow rules allow*. It cannot prove that the
file arrived, the API answered correctly, or the service was any good.

**What the mechanism does enforce, unconditionally:**
- The seller cannot be paid before the release timer without the buyer's
  money having been claimable by the buyer up to that second.
- The buyer can refund unilaterally until the release second — no seller
  consent, no server uptime, no permission.
- The money never sits in an account the seller controls; the rules are a
  ledger primitive (claimable balance predicates), not code we wrote.

**What it does not enforce:** correctness, quality, or existence of delivery.
An attestation is a *stronger promise than "trust me"* — it is signed,
attributable, timestamped, and public on the ledger — but it is still one
party's statement.

**What you should do:** price small, time-box escrows, and treat the buyer's
refund window as the actual dispute mechanism. For anything where you cannot
afford the loss, do not settle with escrow alone until a trusted independent
oracle or arbitration layer exists — that layer is explicitly out of scope
for this release (`docs/PRODUCTION-SPEC.md`: "Claims that seller
self-attestation is independent proof of delivery" is out of scope, and we
keep that promise in the negative direction too: we do not sell escrow as if
it proved delivery).

## 2. Order matching rides on a memo

Money is joined to a deal by the escrow's **memo equaling the order id** the
gateway issued in the `402`. It is verified — an escrow whose memo matches
nothing buys nothing (`stellar/escrow.ts`, tested) — but it is a convention,
not a cryptographic binding between order and balance. Off-chain bookkeeping
(what the buyer's log says it ordered) and on-chain money remain two systems
glued by that id. Keep your order ids unique and your own records next to
them; the export (`paydlux export`, `docs/DEPLOYMENT.md`) exists so your
side of the join is auditable.

## 3. Refund ≠ compensation

The buyer's claim-back gets their money back; it refunds nothing else. No
rely-time lost, no side effects of a partial delivery, no gas elsewhere.
Escrow is a hold-with-exit, not insurance.

## 4. Approval proves bytes, not outcomes

The human approver signs the **exact transaction bytes it displays** — amount,
payee, token, network, and the hash it signs, decoded from the XDR itself
(roadmap P0.6; `phone-app/xdr-check.ts`). It cannot prove the payment was
*wise*: a correctly-displayed payment to a payee you were scammed into naming
is still your signature. The screen is a truth-teller, not a bodyguard.

## 5. External dependencies we do not control

- **Horizon/Stellar availability.** A Horizon outage delays reads and submits;
  it cannot unlock an escrow or bypass a signature. Unconfirmed is always
  held, never assumed (`stellar/submit-verdict.ts`: a timeout is never a
  verdict).
- **Token issuers.** If you settle in an issued token (USDC, any asset), the
  issuer can freeze balances and claw back under *its* rules. Native XLM
  cannot be frozen; issued assets can. Which asset you price in is a trust
  decision about someone else's infrastructure.
- **Trustlines.** A payee who has not opted in to an asset cannot receive it;
  the ledger refuses the payment, funds stay home. Annoying, but the safe
  direction.

## 6. What this release does not do (and says so)

- **Single instance per vault.** Two machines sharing one vault need a shared
  store; the local reservation store does not make budgeting atomic across
  processes, and we do not claim it does (roadmap P0.1 note).
- **No hosted custody, no pooled funds, no hosted signing** — by design, not
  by omission (`docs/KEY-RESPONSIBILITY.md`).
- **XRPL/EVM rails are experiments.** Not shipped, not reachable through the
  production package, and any funds sent through them would be at your own
  risk against unaudited paths.

**The rule this page follows:** every guarantee paydlux makes is enforced by
the ledger or refused in code; anything else we call an attestation, a
convention, or a limitation — never a guarantee.
