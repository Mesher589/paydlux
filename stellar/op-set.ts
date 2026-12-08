// P0.6 — the one allowed operation set, shared by every verifier.
//
// Before this module, the question "is this the kind of transaction this
// approval is for?" was answered three times, inconsistently: the phone
// display checked "exactly one operation, any kind", the desk checked
// "operations[0] is a payment" (a two-operation transaction hid its second
// operation from that check), and reconcileStore kept its own ledger-side
// list. A rule stated three times is three rules, and the drift between them
// is where an approval bypass lives.
//
// The doctrine: an approval is a statement about ONE payment of ONE kind.
// Each kind names its allowed operation types in FULL, not as a first-op
// peek, and anything else — a second operation, a payment dressed as a
// claim, an op with a field missing — is refused with words a human can act
// on. Field-level verification (source, network, sequence, time bounds, memo,
// asset/issuer, amount, destination, claimants) is carried by the exact-hash
// binding: the signed transaction hashes to exactly the bytes the human was
// shown, so every field inside them is verified by identity, not by
// re-reading. This module covers what a hash cannot say: the bytes must also
// BE the kind of payment the record claims to be, and the ledger side must
// recognise the same set of operation types as "our money".
import type { Transaction } from "@stellar/stellar-sdk";

/** The approval kinds paydlux issues. Each maps to exactly one operation set. */
export type ApprovalKind = "payment" | "escrow-release";

/**
 * The exact allowed Stellar operation set for each payment type (P0.6).
 * Deliberately narrow and stated in full: an approval is for one payment,
 * so one transaction carries exactly one operation of exactly this kind.
 * Anything a payment could be confused with (account merge, path payments,
 * claims) is NOT in the payment set, and vice versa.
 */
export const ALLOWED_OPERATION_SET: Record<ApprovalKind, readonly string[]> = {
  // The vault paying out: a plain payment to a destination. A path payment
  // means the route settled through an exchange — a different amount of
  // different money arrived than the human read, so it is not THIS payment.
  payment: ["payment"],
  // Releasing our escrow: claiming the claimable balance this order locked.
  "escrow-release": ["claimClaimableBalance"],
};

/**
 * The operation types that, seen from OUR account on the ledger, are the
 * money this payment row describes leaving us. Narrower than "any way out":
 * a clawback is the issuer seizing, not us paying; a strict-send payment
 * names the amount WE gave, while the payee received an unknown quantity —
 * neither is the payment a human approved, so neither confirms.
 */
export const RECONCOGNISED_PAYMENT_OPS: readonly string[] = ["payment", "path_payment_strict_receive"];

/**
 * Does this decoded transaction match what a payment approval of this kind
 * says it must? Returns a human-reason for refusal, or null when the bytes
 * are exactly that kind of payment. Callers that hold a challenge/add the
 * exact-hash binding on top — this answers the kind question a hash cannot.
 */
export function verifyOpSet(tx: Transaction, kind: ApprovalKind): string | null {
  const allowed = ALLOWED_OPERATION_SET[kind];
  if (tx.operations.length !== 1) {
    return `expected exactly one ${allowed.join("/")} operation, this transaction carries ${tx.operations.length} operation(s) of other or mixed kinds`;
  }
  const op = tx.operations[0] as any;
  if (!allowed.includes(op.type)) {
    return `a ${kind} approval is for ${allowed.join(" or ")}, this transaction carries a '${op.type}' operation`;
  }
  if (kind === "payment") {
    if (typeof op.destination !== "string" || !op.destination.startsWith("G"))
      return "the payment has no valid destination account";
    if (typeof op.amount !== "string" || !(Number(op.amount) > 0))
      return "the payment has no positive amount";
    const asset = op.asset;
    if (!asset || typeof asset.getAssetType !== "function")
      return "the payment names no parsable asset";
  } else {
    if (typeof op.balanceId !== "string" || !op.balanceId)
      return "the escrow release names no claimable balance";
  }
  return null;
}
