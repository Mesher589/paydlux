// Paydlux — the approval half that lives on a phone.
//
// The problem this solves: until now the human's key was a string in the
// seller's own process. That makes "2 of 2" a lie — one machine held both
// halves, so whoever owned that machine was the human.
//
// Split it the way banks and hardware wallets do:
//
//   laptop (seller)   builds the payment, signs with the principal key,
//                     sends the UNSIGNED transaction out
//   phone  (human)    decodes it, shows a person what it says, signs with the
//                     approver key, sends the signature back
//   laptop (seller)   submits the now-complete transaction
//
// The approver seed never travels to the laptop. The phone needs no network to
// sign — it only needs the transaction, and it can refuse.
//
// The signature is over the transaction hash, so the phone is signing THIS
// payment: change the amount or the payee and the signature stops counting.
import {
  Asset, Keypair, Memo, Operation, StrKey, Transaction, TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { Network } from "./vault.ts";
import { passphrase, StellarTxError, txResultName } from "./vault.ts";
import { submitApprovedVerdict } from "./submit-verdict.ts";
import { verifyOpSet } from "./op-set.ts";

/** What the seller sends to the phone. Unsigned on purpose. */
export type ApprovalChallenge = {
  id: string;
  network: Network;
  /** the transaction, as XDR, signed by the principal only */
  xdr: string;
  /** what a human should read before signing */
  summary: {
    payee: string;
    amount: string;
    token: string;
    tokenIssuer: string;
    from: string;
    memo?: string;
    expiresAt?: number;
  };
  hash: string;
};

/**
 * Build the payment and sign it with the principal key only. The result is
 * deliberately incomplete: it reaches the vault's threshold of 2 only once the
 * approver's signature is added.
 */
export async function createApprovalChallenge(opts: {
  vaultAddress: string;
  principal: Keypair;
  payee: string;
  amount: string;
  tokenCode: string;
  tokenIssuer: string;
  /**
   * Set explicitly when the settlement asset is the ledger's own XLM. Without
   * it the code falls back to "named XLM and has no issuer", which is right for
   * every caller today but is a name-based guess, and a name is something an
   * attacker controls.
   */
  native?: boolean;
  network: Network;
  horizon: import("@stellar/stellar-sdk").Horizon.Server;
  id: string;
  memo?: string;
  /** how long the human has to decide; the tx is dead after this */
  decideWithinSeconds?: number;
}): Promise<ApprovalChallenge> {
  const pass = passphrase(opts.network);
  const acc = await opts.horizon.loadAccount(opts.vaultAddress);
  // Do not decide the asset from its NAME. Anyone can issue a token and call it
  // XLM; if the name alone chose the asset, that token would be built here as
  // native XLM and the human would sign a different payment than the one the
  // seller described. The caller states the asset type; the name is only a
  // fallback for callers that predate the flag.
  const native = opts.native ?? (opts.tokenCode === "XLM" && !opts.tokenIssuer);
  const asset = native ? Asset.native() : new Asset(opts.tokenCode, opts.tokenIssuer);

  const built = new TransactionBuilder(acc, { fee: "100", networkPassphrase: pass })
    .addOperation(Operation.payment({ destination: opts.payee, asset, amount: opts.amount }))
    .setTimeout(opts.decideWithinSeconds ?? 1800);
  if (opts.memo) built.addMemo(Memo.text(opts.memo));
  const tx = built.build();
  tx.sign(opts.principal);

  return {
    id: opts.id,
    network: opts.network,
    xdr: tx.toXDR(),
    summary: {
      payee: opts.payee,
      amount: opts.amount,
      token: opts.tokenCode,
      tokenIssuer: opts.tokenIssuer,
      from: opts.vaultAddress,
      memo: opts.memo,
      expiresAt: tx.timeBounds ? Number(tx.timeBounds.maxTime) || undefined : undefined,
    },
    hash: Buffer.from(tx.hash()).toString("hex"),
  };
}

/**
 * What a person (or a phone app) does with a challenge: read it, decide, sign.
 *
 * This function does not talk to the network. It cannot submit anything. It
 * cannot change the amount. It either adds a valid signature or returns the
 * challenge untouched. That is the whole point of running it on the phone.
 */
export function signChallenge(challenge: ApprovalChallenge, approverSeed: string): string {
  const pass = passphrase(challenge.network);
  const tx = TransactionBuilder.fromXDR(challenge.xdr, pass) as unknown as Transaction;
  const hash = Buffer.from(tx.hash()).toString("hex");
  if (hash !== challenge.hash) {
    throw new Error("challenge was altered in transit — hash does not match, refusing to sign");
  }
  tx.sign(Keypair.fromSecret(approverSeed));
  return tx.toXDR();
}

/**
 * Read a challenge without any secrets, to show a human. Deliberately separate
 * from signing so a UI can render it on an untrusted machine.
 *
 * What the human sees is derived from the XDR — the bytes the signature will
 * cover — never from the supplied summary. PDX-08 (Dec 2026 audit): this used
 * to print challenge.summary, so a buggy or hostile integration could show one
 * payment and get signed another: the hash check in signChallenge proves the
 * bytes are intact, not that the DISPLAY matched them. The summary is now only
 * a cross-check: if it disagrees with the decoded transaction, that is printed
 * as a loud warning rather than silently shown, because a divergence here is
 * precisely the "what you see is what you sign" violation this whole file
 * exists to prevent.
 */
export function describeChallenge(challenge: ApprovalChallenge) {
  const pass = passphrase(challenge.network);
  const tx = TransactionBuilder.fromXDR(challenge.xdr, pass) as unknown as Transaction;
  const hash = Buffer.from(tx.hash()).toString("hex");
  if (hash !== challenge.hash) {
    throw new Error("challenge was altered in transit — hash does not match, refusing to display");
  }
  if (tx.operations.length !== 1) {
    // One payment per approval, everywhere the phone signs. A second operation
    // would be invisible in a one-line render and live inside the signed hash.
    throw new Error(`refusing to display: transaction carries ${tx.operations.length} operations, expected exactly one`);
  }
  // P0.6: the single operation must also BE the payment kind the display
  // renders — one operation of the wrong kind (a claim, a merge) would still
  // print a plausible line and get signed.
  const opKind = verifyOpSet(tx, "payment");
  if (opKind) throw new Error(`refusing to display: ${opKind}`);
  const op = tx.operations[0] as any;
  const asset = op.asset;
  const isNative = asset?.getAssetType?.() === "native";
  const derived = {
    amount: String(op.amount),
    token: isNative ? "XLM" : asset.getCode(),
    tokenIssuer: isNative ? "native" : asset.getIssuer(),
    payee: String(op.destination),
  };
  const s = challenge.summary as any;
  const drift: string[] = [];
  if (s) {
    if (String(s.payee) !== derived.payee) drift.push(`payee: summary says ${s.payee}, the transaction pays ${derived.payee}`);
    if (String(s.amount) !== derived.amount) drift.push(`amount: summary says ${s.amount}, the transaction moves ${derived.amount}`);
    if (String(s.token) !== derived.token) drift.push(`token: summary says ${s.token}, the transaction moves ${derived.token}`);
    if (!isNative && s.tokenIssuer && String(s.tokenIssuer) !== derived.tokenIssuer)
      drift.push(`issuer: summary says ${s.tokenIssuer}, the transaction names ${derived.tokenIssuer}`);
  }
  const lines = [
    `pay      ${derived.amount} ${derived.token}`,
    `to       ${derived.payee}`,
    `from     ${tx.source}`,
    `issuer   ${derived.tokenIssuer}`,
    readableMemo((tx as any).memo?.value) ? `note     ${readableMemo((tx as any).memo?.value)}` : null,
    `network  ${challenge.network}`,
    `signs    ${challenge.hash.slice(0, 16)}…`,
  ].filter(Boolean) as string[];
  if (drift.length) {
    lines.unshift("WARNING — the supplied summary disagrees with the signed bytes:");
    for (const d of drift) lines.push(`  ! ${d}`);
    lines.push("Do not sign what you cannot read. What follows is what the transaction ACTUALLY says:");
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * The seller's side: take the phone's signature back and submit. Fails loudly
 * if the transaction is still short of the vault's threshold.
 */
export async function submitApproved(
  signedXdr: string,
  network: Network,
  horizon: import("@stellar/stellar-sdk").Horizon.Server,
  proof:
    | { kind: "payment";
        /** the vault account the money must leave */
        from: string;
        /** the approved amount — a larger payment is a DIFFERENT payment */
        amount: string;
        tokenCode: string;   // "XLM" with tokenIssuer null means native
        tokenIssuer: string | null;
        /** the 64-hex the human saw and approved — carried by the caller who
         *  holds the challenge, so the promise binds to THEIR witness */
        binding?: string }
    // An escrow release moves money IN: there is no outgoing payment to
    // confirm. Only the one honest question applies — did these exact bytes
    // land? — and "applied, nothing recognised" still holds as UNCONFIRMED.
    | { kind: "applied"; binding?: string },
): Promise<{ hash: string; ok: true }> {
  const pass = passphrase(network);
  const tx = TransactionBuilder.fromXDR(signedXdr, pass) as unknown as Transaction;
  if (!tx.signatures.length) throw new Error("no signatures on the returned transaction");
  // The hash a human approved is a promise: the same hex must be what we
  // submit AND what the ledger is asked about. If the returned bytes hash to
  // anything else, they are not the approved transaction — refuse, never
  // resubmit-and-hope under a new identity. The binding is against the
  // CHALLENGE's hash when the caller can supply it (the phone flow has it);
  // without that argument the hash of these bytes is all there is to bind to.
  const approvedHash = Buffer.from(tx.hash()).toString("hex");
  if (proof.binding && proof.binding !== approvedHash) {
    throw new StellarTxError("approval hash mismatch", new Error(
      `the returned bytes hash to ${approvedHash}, not the ${proof.binding} a human approved — these are NOT the approved transaction`));
  }
  // P0.6: the hash binds these bytes to the approval; the operation set says
  // whether those bytes are the KIND of payment the approval was for. A
  // self-consistent bundle (matching binding) whose operation is a merge or a
  // claim of someone else's balance is still refused here, before submit.
  const wrongKind = verifyOpSet(tx, proof.kind === "applied" ? "escrow-release" : "payment");
  if (wrongKind) {
    throw new StellarTxError("operation set violation", new Error(
      `refusing to submit: ${wrongKind} — the bytes bound to this approval are not the payment kind it certifies`));
  }
  const outcome = await submitApprovedVerdict(signedXdr, network, horizon, proof);
  if (!outcome.ok && outcome.settled) {
    // The submit call failed but the LEDGER says these very bytes landed.
    // The ledger wins: report the payment, with the envelope's word kept.
    return { hash: approvedHash, ok: true };
  }
  if (!outcome.ok) {
    const v = outcome.verdict;
    // StellarTxError.code carries the ledger's own word, so every existing
    // caller that pattern-matches on it keeps working — now with an honest
    // message behind the code. And the raw error travels along: a wrapper
    // that dropped the rejection envelope made every downstream readSubmit-
    // Envelope classify as "no decodable envelope" — the ledger had plainly
    // ANSWERED (tx_bad_auth, live) and we would have called that silence.
    throw new StellarTxError(v.code, new Error(
      v.kind === "definitive" ? `rejected for good by the ledger: ${v.code}`
      : v.kind === "retryable" ? `rejected before applying: ${v.code} (only the fee may change — a rebuild needs new human approval)`
      : `${v.code} — the approved bytes are still valid; the ledger was asked and said: ${outcome.ledgerDetail ?? "no answer"}`)
      , outcome.raw);
  }
  return { hash: approvedHash, ok: true };
}

/**
 * A memo can arrive as text or as raw bytes depending on how the transaction was
 * decoded. Show a human words, never a byte list.
 */
function readableMemo(memo: unknown): string {
  if (typeof memo === "string") return memo;
  if (Array.isArray(memo) || memo instanceof Uint8Array) {
    try { return Buffer.from(memo as ArrayLike<number>).toString("utf8"); } catch { return String(memo); }
  }
  return String(memo ?? "");
}

/** A stable, scannable form of a challenge — what a phone would read from a QR code. */
export function challengeQrPayload(challenge: ApprovalChallenge) {
  return `paydlux:1\n${challenge.id}\n${challenge.network}\n${challenge.hash}\n${challenge.xdr}`;
}

/** Parse what a QR code carried. Rejects a payload whose hash disagrees. */
export function parseChallengeQr(payload: string): ApprovalChallenge {
  const [tag, id, network, hash, xdr] = payload.split("\n");
  if (tag !== "paydlux:1") throw new Error("not a paydlux approval payload");
  if (network !== "testnet" && network !== "public") throw new Error("unknown network");
  const tx = TransactionBuilder.fromXDR(xdr, passphrase(network as Network)) as unknown as Transaction;
  const actual = Buffer.from(tx.hash()).toString("hex");
  if (actual !== hash) throw new Error("payload was tampered with: hash mismatch");
  const op = tx.operations[0] as any;
  const asset = op.asset;
  return {
    id, network: network as Network, xdr, hash,
    summary: {
      payee: op.destination,
      amount: op.amount,
      token: asset?.getCode ? asset.getCode() : "XLM",
      tokenIssuer: asset?.getIssuer ? (asset.getIssuer() ?? "native") : "native",
      from: tx.source,
      memo: readableMemo((tx as any).memo?.value),
    },
  };
}

export { StrKey };
