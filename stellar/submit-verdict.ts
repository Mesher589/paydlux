// P0.6 — the submission verdict.
//
// The rule this module exists for: a gateway timeout is never a verdict.
// Only the ledger settles a payment, and only certain rejection codes prove
// a transaction could never have landed. Everything else keeps the exact
// approved bytes ALIVE — same hash, same approval, same payment id — so the
// outcome is LOOKED UP, never rebuilt behind the human's back.
//
// No invented field names: every envelope field read here (extras.result_xdr,
// extras.result_codes, the SDK's TransactionFailedError accessors) is one the
// SDK itself documents or vault.ts/escrow.ts already consume from live
// Horizon errors. The ledger probe uses the SAME plain-HTTP reads proven
// against the real Horizon in payment-store-check.ts (tx JSON with
// .successful, /operations with _embedded.records) — and the SAME money rule:
// a real-but-unrelated transaction never confirms our payment.
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { passphrase, txResultName, type Network } from "./vault.ts";

export type SubmitVerdict =
  /** The ledger PROVES this tx can never land: envelope validation failed
   *  (auth, sequence, window, no source account) BEFORE operations ran.
   *  Safe to stop, fail, release, tell the human. Retrying is pointless. */
  | { kind: "definitive"; code: string }
  /** Rejected before execution because the NETWORK moved (fee floor,
   *  minimum reserves). Content intact; only a fee bump is a legitimate
   *  next move — and only where the caller holds a key that can re-sign. */
  | { kind: "retryable"; code: string }
  /** It APPLIED and reversed (tx_failed). Whether money moved is a ledger
   *  question, never an envelope question. Hold, then probe. */
  | { kind: "applied_failed"; code: string }
  /** 5xx, timeout, fetch failure, op-level failures (tx_inner), tx_timeout,
   *  unreadable envelope: unknown. Unknown is held and ASKED (probeTx),
   *  never guessed. */
  | { kind: "unknown"; code: string };

/** Proof-of-never-landed: Horizon reports these as the transaction-level
 *  code, and by protocol definition the operations never executed — no
 *  money can have moved. (Codes named exactly as Horizon emits them.) */
const DEFINITIVE_MAIN = new Set<string>([
  "tx_bad_auth", "tx_bad_auth_extra", "tx_bad_auth_old", "tx_bad_seq",
  "tx_no_account", "tx_missing_operation", "tx_too_late", "tx_bad_precondition",
]);

/** The environment moved, the bytes are fine: fee floors and reserves.
 *  The ONLY sanctioned rebuild is fee-up-then-identical (escrow.ts already
 *  rebuilds exactly this way), where a key the caller controls re-signs. */
const RETRYABLE_MAIN = new Set<string>([
  "tx_insufficient_fee", "tx_insufficient_min_reserve",
  "tx_insufficient_min_persistent_reserve", "tx_insufficient_min_trade_reserve",
]);

/** Read the rejection envelope in trust order: the SDK's own typed accessor
 *  first, then the raw Horizon extras (vault.ts/escrow.ts read the same
 *  fields), then vault.ts's numeric decoder on the result bytes. A main
 *  code is REQUIRED — an envelope naming none classifies as unknown, never
 *  as a silent "no". Codes are normalised to Horizon's snake_case words. */
export function readSubmitEnvelope(e: any): { main?: string; opCodes: string[] } | null {
  // Nothing typed, no raw body: this error carries NO envelope, and an error
  // that is not a Horizon rejection must classify as unknown from the FIRST
  // line, not by wandering the readers (a foreign object with a throwing
  // getResultCodes would otherwise be reported as "main result unreadable").
  if (typeof e?.getResultCodes !== "function" && e?.response?.data?.extras === undefined
      && e?.response?.data?.result_xdr === undefined) return null;
  // Codes arrive in Horizon's own vocabulary — snake_case words ("tx_bad_auth",
  // "op_underfunded"), captured live against testnet, matching what vault.ts and
  // escrow.ts already read from extras.result_codes. One norm, everywhere.
  let main: string | undefined;
  let opCodes: string[] = [];
  const norm = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : undefined);
  try {
    // The SDK's documented accessor, proven live: { transaction, operations }.
    if (typeof e?.getResultCodes === "function") {
      const rc = e.getResultCodes();
      main = norm(rc?.transaction);
      if (Array.isArray(rc?.operations)) opCodes = rc.operations.map((x: unknown) => String(x).toLowerCase());
    }
  } catch { /* accessor present but throwing — fall through to the raw body */ }
  const env = e?.response?.data?.extras;
  if (!main && env?.result_codes) {  // (guarded above: extras is Horizon's documented shape)
    main = norm(env.result_codes.transaction);
    if (Array.isArray(env.result_codes.results)) opCodes = env.result_codes.results.map((x: unknown) => String(x).toLowerCase());
  }
  if (!main && env?.result_xdr) {
    // Last resort: vault.ts's numeric decoder on the result bytes (readInt32BE(8)
    // — feeCharged occupies 0..7). It yields UPPERCASE names ("BAD_AUTH"); map
    // into Horizon's vocabulary so the classification tables see ONE language.
    const name = txResultName(String(env.result_xdr));
    if (name && !name.startsWith("code ")) main = `tx_${name.toLowerCase()}`;
  }
  if (!main && !opCodes.length) return null;
  return { main, opCodes };
}

/**
 * Classify a horizon.submitTransaction() rejection WITHOUT ever treating
 * silence as absence. Fail-closed bias: a result claiming success inside a
 * catch branch is a paradox to be asked about (UNKNOWN), not celebrated.
 */
export function classifySubmitRejection(e: any): SubmitVerdict {
  // An error that ALREADY carries a verdict from this module (the phone path
  // re-throws them as StellarTxError) is classified once and for all —
  // re-reading its envelope could only re-decide what was decided.
  if (e?.verdict && typeof e.verdict.kind === "string") return e.verdict as SubmitVerdict;
  const env = readSubmitEnvelope(e);
  if (!env) return { kind: "unknown", code: describeRaw(e) };
  const { main, opCodes } = env;
  if (!main) return { kind: "unknown", code: `main result unreadable (op codes: ${opCodes.join(",") || "none"})` };
  if (main === "tx_success") {
    // The submit THREW yet the ledger says it landed: it is likely IN.
    // Ask the ledger for the money question; never decide from an envelope.
    return { kind: "unknown", code: "envelope says tx_success but submit failed" };
  }
  if (main === "tx_failed") return { kind: "applied_failed", code: main + (opCodes.length ? ` [${opCodes.join(",")}]` : "") };
  if (RETRYABLE_MAIN.has(main)) return { kind: "retryable", code: main };
  if (DEFINITIVE_MAIN.has(main)) return { kind: "definitive", code: main };
  // tx_inner (an operation failed — money state undecidable from the
  // envelope), tx_timeout, tx_too_early and every code this module does not
  // know by name: all hold, all get asked.
  return { kind: "unknown", code: main + (opCodes.length ? ` [${opCodes.join(",")}]` : "") };
}

function describeRaw(e: any): string {
  const status = e?.response?.status ?? e?.status;
  if (status) return `no decodable envelope (HTTP ${status})`;
  return `no decodable envelope (${String(e?.message ?? e ?? "").slice(0, 160)})`;
}

export type LedgerProbe = {
  kind: "CONFIRMED" | "NOT_LANDED" | "UNCONFIRMED";
  detail: string;
};

/**
 * Read-only ledger probe by EXACT hash, with P0.7's proof rule: CONFIRMED
 * requires a SUCCESSFUL transaction whose operations contain OUR money —
 * from us, at least this amount, this asset. A successful-but-unrelated
 * transaction never confirms; absence (404, timeout, lagging shard) is
 * UNCONFIRMED, never "never landed". NOT_LANDED is reserved for codes the
 * ledger states with certainty — and only `definitive` envelope codes are
 * ever promoted to that word, by policy, at classifyLedgerVerdict().
 */
export type ProbeOpts = {
  horizonUrl: string;
  hash: string;
  fetchFn?: typeof fetch;
} & ({
  /** money OUT (a vault payment): confirmation names the money. */
  from: string;
  amount: string;
  tokenCode: string;    // "XLM" with tokenIssuer null means native
  tokenIssuer: null | string;
  kind?: "payment";
} | {
  /** money IN (an escrow claim): there is no outgoing payment to name, so
   *  the honest ceiling is "these exact bytes applied" — never CONFIRMED. */
  kind: "applied";
});

export async function probeTx(opts: ProbeOpts): Promise<LedgerProbe> {
  const { horizonUrl, hash } = opts;
  if (opts.kind === "applied") {
    try {
      const r = await (opts.fetchFn ?? fetch)(`${horizonUrl}/transactions/${hash}`);
      if (r.status === 404) return { kind: "UNCONFIRMED", detail: "not found on this Horizon yet" };
      if (!r.ok) return { kind: "UNCONFIRMED", detail: `ledger read returned HTTP ${r.status}` };
      const body = await r.json().catch(() => null) as any;
      if (body?.successful === false) return { kind: "NOT_LANDED", detail: "the ledger says this transaction failed" };
      if (body?.successful !== true) return { kind: "UNCONFIRMED", detail: "ledger outcome unreadable" };
      return { kind: "UNCONFIRMED", detail: "applied — an escrow release has no outgoing payment to confirm" };
    } catch (e: any) {
      return { kind: "UNCONFIRMED", detail: `ledger read failed: ${String(e?.message ?? e).slice(0, 120)}` };
    }
  }
  const { from, amount, tokenCode, tokenIssuer } = opts as Extract<ProbeOpts, { kind?: "payment" }>;
  const f = opts.fetchFn ?? fetch;
  try {
    const r = await f(`${horizonUrl}/transactions/${hash}`);
    if (r.status === 404) return { kind: "UNCONFIRMED", detail: "not found on this Horizon yet" };
    if (!r.ok) return { kind: "UNCONFIRMED", detail: `ledger read returned HTTP ${r.status}` };
    const body = await r.json().catch(() => null) as any;
    if (!body) return { kind: "UNCONFIRMED", detail: "ledger answer unreadable" };
    if (body.successful === false) return { kind: "NOT_LANDED", detail: "the ledger says this transaction failed" };
    if (body.successful !== true) return { kind: "UNCONFIRMED", detail: "ledger outcome unreadable" };
    const ops = await f(`${horizonUrl}/transactions/${hash}/operations?limit=200`);
    if (!ops.ok) return { kind: "UNCONFIRMED", detail: "settled but operations unreadable — holding" };
    const records = ((await ops.json().catch(() => null)) as any)?._embedded?.records ?? [];
    if (!records.length) return { kind: "UNCONFIRMED", detail: "settled with zero readable operations — holding" };
    const native = tokenCode === "XLM" && !tokenIssuer;
    const hit = records.find((o: any) =>
      (o.type === "payment" || o.type === "path_payment_strict_receive")
      && (o.from ?? o.source_account) === from
      // EXACT amount, compared in whole stroops: 4.50 and 4.5000000 are the
      // same money, and a payment of 3.00 when we promised 4.50 is NOT the
      // payment we are asking about. A ">=" tolerance here would let
      // "our money, roughly" confirm a different transaction.
      && String(o.amount ?? o.source_amount ?? "") !== ""
      && Math.round(Number(o.amount ?? o.source_amount) * 1e7) === Math.round(Number(amount) * 1e7)
      && (native
        ? o.asset_type === "native"
        : o.asset_code === tokenCode && o.asset_issuer === tokenIssuer));
    if (hit) return { kind: "CONFIRMED", detail: `ledger payment ${hit.id ?? hash}` };
    // Applied, but nothing we recognise as OUR money: a payment we didn't
    // make is not OUR payment. The honest word stays UNCONFIRMED.
    return { kind: "UNCONFIRMED", detail: `applied with ${records.length} operation(s), none matching our money` };
  } catch (e: any) {
    return { kind: "UNCONFIRMED", detail: `ledger read failed: ${String(e?.message ?? e).slice(0, 120)}` };
  }
}

/**
 * Submit HUMAN-APPROVED bytes and translate the answer honestly — the path
 * for anything a human signed on a phone. The invariant: the human approved
 * THESE bytes, so nothing here may rebuild, reprice or re-window them;
 * "retryable" is a verdict to RETURN, not to loop on. What it does on
 * applied_failed/unknown is ask the ledger for the exact hash — because
 * absence of news is not news of absence.
 */
export async function submitApprovedVerdict(
  signedXdr: string,
  network: Network,
  horizon: import("@stellar/stellar-sdk").Horizon.Server,
  proof: Omit<Parameters<typeof probeTx>[0], "horizonUrl" | "hash">,
): Promise<{ ok: true; hash: string } | {
  ok: false;
  /** The ledger PROVES the payment landed, even though submit reported failure. */
  settled: boolean;
  verdict: SubmitVerdict;
  ledgerDetail?: string;
  /** The untouched SDK rejection, carried so callers who re-throw can keep
   *  the ledger's bytes readable by the next classifier (StellarTxError.raw). */
  raw?: unknown;
}> {
  const tx = TransactionBuilder.fromXDR(signedXdr, passphrase(network)) as any;
  const hashHex = Buffer.from(tx.hash()).toString("hex");
  // The server the caller actually talks to — its answers are the ledger
  // answer. Deriving the URL from the network label would ask a DIFFERENT
  // server than the one that just rejected our bytes.
  const horizonUrl = horizon.serverURL.toString().replace(/\/+$/, "");
  const ask = () => probeTx({ horizonUrl, hash: hashHex, ...proof } as Parameters<typeof probeTx>[0]);
  try {
    await horizon.submitTransaction(tx);
    return { ok: true, hash: hashHex };
  } catch (e) {
    const verdict = classifySubmitRejection(e);
    // EVERY rejection gets the ledger question, even one the envelope calls
    // "definitive": the replay case proves why that is the honest rule. A
    // rejected resubmission of settled bytes comes back tx_bad_auth — the
    // envelope says "rejected for good"; the ledger says "THOSE bytes are
    // settled, look at the first one". Only the probe of the exact approved
    // hash may answer "did our money move".
    {
      const p = await ask();
      if (p.kind === "CONFIRMED") return { ok: false, settled: true, verdict, ledgerDetail: p.detail, raw: e };
      if (verdict.kind === "applied_failed" || verdict.kind === "unknown")
        return { ok: false, settled: false, verdict, ledgerDetail: p.detail, raw: e };
    }
    return { ok: false, settled: false, verdict };
  }
}
