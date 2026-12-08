# Support, disputes, and incidents — who tells whom, when

Process for the customer-operated release (P2, roadmap "Establish support,
dispute and incident communication processes"). Paydlux ships no hosted
service and holds no funds — so "support" here means what we can honestly
promise, and what only the operator can do.

## Support (questions about the product)

- **Email:** founder@paydlux.com (support@paydlux.com is the same inbox).
- **Response time:** within 3 business days. Yes for questions, no for money:
  we cannot touch, move, or unfreeze anyone's funds — that is what
  non-custodial means, and it is a feature.
- **What to include** so the first reply can be useful: version
  (`paydlux --version`), network (public/testnet), the command you ran
  (seeds redacted), and the desk/audit log lines around the failure. Audit
  lines are already redacted by design (`stellar/audit.ts`) — they are safe
  to paste.
- **Before emailing:** `docs/DEPLOYMENT.md` covers the four things that
  usually bite (single instance per vault, stop file, backups, approval
  links); `docs/VAULT-ROTATION.md` covers lost keys.

## Disputes (buyer ↔ seller)

Paydlux is **not an arbitrator** and holds nothing to arbitrate with. The
dispute mechanism is the escrow design itself, stated in
`docs/LIMITATIONS.md §1`:

- **Before the release timer:** the buyer refunds unilaterally —
  `paydlux escrow --refund <id>`, no consent needed. That right working is
  the answer to most disputes, and it needs neither party's support ticket.
- **After release:** the money is the seller's on the ledger; no software,
  including ours, can take it back. What remains is the public, signed
  attestation trail — export (`paydlux export --verify`), the escrow's
  creating transaction, and the memo/order-id join — which is what a
  payment-provider's word plus a ledger receipt looks like when someone
  asks you to prove it.
- **When we get involved in a dispute:** only to explain, from our logs and
  the ledger, what the software did and refused. We will provide an
  attestation of what our code decided, and we will never pretend to be
  able to reverse a signature.

## Incidents (something is wrong with the money paths)

An **incident** is any event where a payment could move without both
signatures, outside policy, or not as the approver saw it. Anything else is
a bug, handled below.

1. **Operator — stop first, ask later.** `touch <config>.STOP` freezes
   buying at entry and at signing, fail-closed, no restart needed
   (`docs/DEPLOYMENT.md → Emergency stop`). If approval links may be
   exposed: `paydlux caps revoke` the affected rows (kills them on their
   next request). These two actions bound the damage; nothing else does.
2. **Operator — tell us, immediately:** founder@paydlux.com with "INCIDENT"
   in the subject. Send the audit log and store file (they are secrets-free
   by shape; keys never appear in them by construction — see `SECURITY.md`
   key-handling section). First response: within **1 business day**, and if
   the report looks real, that same day.
3. **Us — communication from then on.** Acknowledged → reproduced (or not) →
   fix + adversarial test → released with a version boundary and plain
   release notes (`docs/RELEASES.md`). Operators running affected versions
   are told which versions are affected and what to upgrade to; where a
   finding is exploitable live, the advisory says **stop first, upgrade
   second**, in those words.
4. **Counterparties.** If a released payment may have deviated from what a
   human approved, we help the affected operator identify the exact tx
   hashes (the export carries the hash each approval bound to, P0.6) so the
   counterparty can check their own receive-side records. The ledger is the
   shared source of truth; both sides get the same hashes, not our summary
   of them.
5. **Public close.** Fixed incidents get a section in `SECURITY.md` (the
   pattern is established: the hole, the evidence, the fix, affected
   versions), and reporters get credit unless they ask not to.

**Bugs that are not incidents** follow the same inbox and the normal 3-day
track; if triage decides a "bug" can move money it doesn't like, it is
reclassified as an incident and the clock resets to the 1-day track.
