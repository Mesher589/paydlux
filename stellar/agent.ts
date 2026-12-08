// The agent side. This is all a buyer has to write.
//
//   const agent = new PaydluxAgent({ gateway: "http://localhost:4021", agentKey });
//   const res = await agent.get("https://api.example.com/data");
//
// The agent holds one key of two. It can ask, and it can execute a mandate a
// human already signed. It cannot move money on its own — the ledger refuses.
import { Horizon, Keypair, Transaction } from "@stellar/stellar-sdk";
import { passphrase, parseToken, type Mandate } from "./vault.ts";
import { createEscrow, reviewSellerEscrowTerms, type BuyerEscrowPolicy } from "./escrow.ts";
import { guardedFetch } from "./net-guard.ts";

const PAY_HEADER = "x-payment";
let warnedFetchInjection = false; // P1.1: injected-fetch warning fires once per process

export type AgentConfig = {
  /** the agent's own key. One of two signers on the vault. */
  agentKey: string;
  /** where to send the payment proof once a gateway asks for one */
  network?: "testnet" | "public";
  /** max attempts before giving up */
  maxRetries?: number;
  /** approval mode: how long to wait for a human, and how often to poll */
  approvalTimeoutMs?: number;
  pollMs?: number;
  fetch?: typeof fetch;
  /**
   * Let loopback/private targets through the SSRF guard. Off by default: a
   * seller URL must never be able to point this process at localhost, a
   * private network, or a cloud metadata address. Set true only for local
   * dev against a gateway on 127.0.0.1.
   */
  allowPrivateEndpoints?: boolean;
  /** injectable DNS resolver (tests) */
  resolveDns?: (host: string) => Promise<string[]>;
  /**
   * The buyer's own escrow rules, enforced BEFORE any signature. A seller's
   * 402 header is a request, not a deal: amounts, vault addresses, assets and
   * the release timer are all judged against this policy first.
   */
  escrowPolicy?: BuyerEscrowPolicy;
  /**
   * Called with the seller's parsed terms after every 402, before this agent
   * signs, parks or locks anything. Return a string to refuse (it becomes the
   * reason), null/undefined to allow. This is where a policy belongs: prompt
   * instructions are advisory, the execution path is not. (PDX-04.)
   */
  authorize?: (terms: { url: string; mode?: string; amount?: number; vault?: string; orderId?: string })
    => string | null | undefined | Promise<string | null | undefined>;
  /** print a one-line nudge the first time this process meets a 402 seller
   *  we cannot vouch for, pointing at `paydlux check`. Default on. */
  checkHint?: boolean;
  /** where the nudge goes. Default console.error. */
  log?: (msg: string) => void;
};

export type PayResponse<T = string> = {
  ok: boolean;
  status: number;
  data?: T;
  tx?: string;
  /** set when a human has to approve */
  handle?: string;
  /**
   * Why a payment was refused, as the seller named it: "mandate_refused" (the
   * seller's spending ceiling — retrying the same request can never work) or
   * "payment_denied" (a human said no to this one). Without the distinction an
   * agent retries a refused payment forever, which is exactly what a polite
   * buyer does.
   */
  error?: string;
  /** where a human approves (the seller's desk) */
  desk?: string;
  /** where THIS buyer polls for the answer (the gateway, no key needed) */
  statusUrl?: string;
  /**
   * Escrow mode: the seller's order id, and what the ledger now says about the
   * locked money. `escrow.refundUntil` is the buyer's own protection — until
   * that second the buyer can claim the money back without the seller.
   */
  order?: string;
  escrow?: { id: string; amount: string; releaseAt: number; refundUntil: number; lockTx: string };
  reason?: string;
  requirements?: any;
};

/**
 * The ONE status vocabulary interpretation (round-6, auditor P0-1): a status
 * record means exactly one of four things, and only recognised terminal
 * outcomes may move money or start a grace period.
 *  - "settled":     a tx hash is claimed — a CLAIM: the ledger confirms it,
 *                 nothing else does;
 *  - "denial":      a recognised terminal NO — grace period starts;
 *  - "affirmative": a recognised terminal YES with no hash yet — decision
 *                 yes, money not yet: keep holding, ledger decides;
 *  - "waiting":     pending, awaiting_phone, or ANY unrecognisable body —
 *                 changes NOTHING. Recording an unknown body as a denial is
 *                 how a routine poll kills a payment a human will approve.
 */
export const SETTLE_CLAIM_KEYS = ["tx", "tx_hash", "transaction"] as const;
export const DENIAL_STATUS = new Set(["denied", "failed", "expired", "cancelled", "canceled", "rejected", "refused"]);
export const AFFIRMATIVE_STATUS = new Set(["approved", "settled", "paid", "completed", "complete", "confirmed"]);
export type PollVerdict = "settled" | "denial" | "affirmative" | "waiting";

export function classifyStatusRecord(rec: unknown): PollVerdict {
  const r = rec as any;
  if (r && SETTLE_CLAIM_KEYS.some((k) => r[k])) return "settled";
  const st = String(r?.status ?? "").toLowerCase();
  if (DENIAL_STATUS.has(st)) return "denial";
  if (AFFIRMATIVE_STATUS.has(st)) return "affirmative";
  return "waiting"; // unknown shape: hold, never decide (fail-closed)
}

export class PaydluxAgent {
  private static seen = new Set<string>(); // hosts nudged this process
  private key: Keypair;
  private cfg: Required<Pick<AgentConfig, "network" | "maxRetries" | "approvalTimeoutMs" | "pollMs">> & AgentConfig;

  constructor(cfg: AgentConfig) {
    this.key = Keypair.fromSecret(cfg.agentKey);
    this.cfg = {
      network: "testnet", maxRetries: 3, approvalTimeoutMs: 120_000, pollMs: 2_000, ...cfg,
    };
  }

  get publicKey() { return this.key.publicKey(); }

  /** the fetch this process uses: an injected one wins, else the SSRF guard. */
  private http(): (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{
    ok: boolean; status: number; headers: { get(n: string): string | null }; text(): Promise<string>; json(): Promise<unknown>;
  }> {
    if (this.cfg.fetch) {
      // P1.1: an injected fetch bypasses every protection in net-guard.
      // Legitimate in tests; LOUD in production — nobody should ship it
      // without seeing it in the log at least once.
      if (!warnedFetchInjection) {
        warnedFetchInjection = true;
        console.error("paydlux agent: WARNING — an injected fetch is in use; the SSRF guard, https floor and byte caps are BYPASSED. Test harnesses only.");
      }
      return this.cfg.fetch as never;
    }
    return (url, init) => guardedFetch(url, init, {
      allowPrivate: this.cfg.allowPrivateEndpoints,
      resolve: this.cfg.resolveDns,
    });
  }

  /**
   * GET a paid resource. Handles the 402 handshake: read what the seller
   * wants, satisfy it, retry once with the proof attached.
   */
  async get<T = string>(url: string, opts: { mandate?: Mandate; body?: string; buyerKey?: string } = {}): Promise<PayResponse<T>> {
    const f = this.http();

    const first = await f(url, { method: opts.body ? "POST" : "GET", body: opts.body });
    if (first.status !== 402) {
      return { ok: first.ok, status: first.status, data: (await first.json().catch(() => first.text())) as T };
    }
    const reqs = parseRequirements(first.headers.get(PAY_HEADER));
    if (!reqs) return { ok: false, status: 402, reason: "seller sent 402 without payment terms", requirements: null };
    // Every path below either signs, parks at a desk, or locks money. Judge
    // the seller's terms against the buyer's policy HERE — not via a tool the
    // agent might forget to call. (PDX-04: the check was advisory before.)
    if (this.cfg.authorize) {
      const refuse = await this.cfg.authorize({
        url, mode: reqs.mode,
        amount: reqs.maxAmountRequired != null ? Number(reqs.maxAmountRequired) : undefined,
        vault: reqs.escrow?.vault ?? reqs.vault,
        orderId: reqs.order,
      });
      if (refuse) return { ok: false, status: 402, reason: `refused by buyer policy: ${refuse}`, requirements: reqs };
    }
    // The moment of doubt about a stranger's endpoint is HERE, not on a docs
    // page. Nudge once per host per process; the ask is free, so the hint
    // never pushes anyone into spending by surprise.
    if (this.cfg.checkHint !== false) {
      try {
        const host = new URL(url).host;
        if (!PaydluxAgent.seen.has(host)) {
          PaydluxAgent.seen.add(host);
          (this.cfg.log ?? ((m: string) => console.error(m)))(
            `paydlux: first payment to ${host} — run \`paydlux check "${url}"\` to see the seller's terms verified before money moves (0.08 XLM, ~$0.01). Silence this with checkHint: false.`);
        }
      } catch { /* a malformed url will fail the payment anyway */ }
    }
    // The 402 body carries the order id for escrow routes: the memo on the
    // buyer's lock transaction has to name it, so it must be known before any
    // money is locked.
    const j0: any = await first.json().catch(() => ({}));

    if (reqs.mode === "approval") {
      // Tell the seller we want it. The seller parks the request at the
      // approval desk and a person decides. We do not get to decide.
      const intent = signIntent(url, reqs, this.key);
      const parked = await f(url, {
        method: opts.body ? "POST" : "GET", body: opts.body,
        headers: { [PAY_HEADER]: JSON.stringify({ intent }) },
      });
      const j: any = await parked.json().catch(() => ({}));
      // A 200 here means the human already approved this request — the seller
      // serves the content on the retry. Reporting "needs approval" in that case
      // would leave a buyer polling forever for a payment that is already paid.
      if (parked.status === 200) {
        return { ok: true, status: 200, data: (j.data ?? j) as T, tx: j.tx };
      }
      return { ok: false, status: parked.status, handle: j.handle, error: j.error, desk: j.desk,
        statusUrl: j.statusUrl, requirements: reqs,
        reason: j.reason ?? "a human has to approve this payment" };
    }

    if (reqs.mode === "escrow") {
      // Escrow is the opposite of the other two modes: the buyer keeps the
      // power. The money is locked in a claimable balance the seller cannot
      // touch until the release timer, and the buyer can reclaim it any time
      // before then. So the buyer needs its OWN funding key here — not the
      // agent key, which is a signer on a vault and has no business paying.
      if (!opts.buyerKey) {
        return { ok: false, status: 402, requirements: reqs,
          reason: "this route is sold against escrow; pass buyerKey (the account that funds the escrow)" };
      }
      const orderId = j0.order ?? reqs.order;
      if (!orderId) return { ok: false, status: 402, requirements: reqs, reason: "seller did not name an order id" };
      // Judge the deal with the BUYER's rules before any signature. The old
      // code computed now + seller's releaseSeconds and signed — a seller who
      // said `releaseSeconds: 0` got money claimable on arrival.
      // (PDX-01, the audit's only fund-loss scenario.)
      const review = reviewSellerEscrowTerms(reqs, this.cfg.escrowPolicy);
      if (!review.ok) {
        return { ok: false, status: 402, requirements: reqs, order: orderId,
          reason: `escrow refused by buyer policy: ${review.reason}` };
      }
      const buyerKp = Keypair.fromSecret(opts.buyerKey);
      let locked;
      try {
        locked = await createEscrow(this.cfg.network!, {
          orderId,
          asset: parseToken(String(reqs.token?.code ?? "XLM"), reqs.token?.issuer),
          amount: review.amount,
          buyer: buyerKp.publicKey(),
          vault: review.vault,
          releaseAt: review.releaseAt,
        }, buyerKp);
      } catch (e) {
        return { ok: false, status: 402, requirements: reqs, order: orderId,
          reason: `could not lock the escrow: ${(e as Error).message}` };
      }
      const retry = await f(url, {
        method: opts.body ? "POST" : "GET", body: opts.body,
        headers: { [PAY_HEADER]: JSON.stringify({ escrow: locked.escrow.balanceId }) },
      });
      const j: any = await retry.json().catch(() => ({}));
      if (retry.status === 200) {
        return {
          ok: true, status: 200, data: (j.data ?? j) as T, requirements: reqs,
          order: j.order, escrow: j.escrow,
          // The buyer's protection, spelled out: until escrow.refundUntil this
          // money is still claimable back by the buyer, no seller consent needed.
          // The hash we report is OUR OWN submitted lock transaction — never the
          // seller's echo of it (audit round-2: seller-reported hashes are claims).
          tx: locked.txHash ?? j.escrow?.lockTx,
        };
      }
      return { ok: false, status: retry.status, reason: j.reason ?? "escrow refused", requirements: reqs, order: orderId };
    }

    if (!opts.mandate) {
      return { ok: false, status: 402, requirements: reqs,
        reason: "seller wants a pre-authorised mandate and none was supplied" };
    }

    // Sign locally, then send. Signing does not change the hash (the hash is
    // over the unsigned body), so the vault still recognises the mandate.
    const signed = new Transaction(opts.mandate.envelope, passphrase(this.cfg.network!));
    signed.sign(this.key);
    const proof = { envelope: signed.toXDR(), mandateHash: opts.mandate.hash };
    const retry = await f(url, {
      method: opts.body ? "POST" : "GET",
      body: opts.body,
      headers: { [PAY_HEADER]: JSON.stringify(proof) },
    });
    const j: any = await retry.json().catch(() => ({}));
    if (retry.status === 200) {
      return { ok: true, status: 200, data: (j.data ?? j) as T, tx: j.tx, requirements: reqs };
    }
    return { ok: false, status: retry.status, reason: j.reason ?? "payment rejected", requirements: reqs };
  }

  /**
   * Sign and submit a mandate envelope directly to Horizon. Used when the
   * gateway wants the payment settled before it serves anything.
   */
  async submitEnvelope(mandate: Mandate): Promise<Awaited<ReturnType<Horizon.Server["submitTransaction"]>>> {
    const tx = new Transaction(mandate.envelope, passphrase(this.cfg.network!));
    tx.sign(this.key);
    const h = new Horizon.Server(this.cfg.network === "public"
      ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");
    // A 504 here is not a verdict — our money may already be in flight. Ask
    // the ledger for this transaction's hash before retrying; if it applied,
    // report it, whatever the gateway said at the time.
    const rawHash: any = tx.hash();
    const hash: string = typeof rawHash === "string" ? rawHash : Buffer.from(rawHash).toString("hex");
    for (let attempt = 1; ; attempt++) {
      try {
        return await h.submitTransaction(tx);
      } catch (e: any) {
        const st = e?.response?.status;
        const transient = (typeof st === "number" && (st === 429 || st >= 500))
          || /timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang/i.test(String(e?.message ?? e));
        if (!transient || attempt >= 5) throw e;
        try {
          const seen: any = await h.transactions().transaction(hash).call();
          if (seen) return { hash, ...seen } as any;
        } catch { /* not on the ledger — safe to retry the exact envelope */ }
        await new Promise((r) => setTimeout(r, 2000 * 2 ** (attempt - 1)));
      }
    }
  }

  /**
   * Wait for a human to decide on an approval-mode payment.
   * Returns the settled record, or null on deny/timeout.
   *
   * Pass the response you got from get() — that is the whole point of the
   * handle. It carries the exact URL to poll. Poll the GATEWAY, never the desk:
   * the desk is the human's surface, gated behind a portal key, and whoever
   * holds that key can approve. A buyer must never have it. The gateway's
   * status route answers for a handle it handed out and reveals only what the
   * buyer already knows (id, price, status) plus the tx hash once it settles.
   */
  async waitForApproval(res: PayResponse | string, handle?: string) {
    const f = this.http();
    const url = typeof res === "string"
      ? `${res.replace(/\/+$/, "")}/pay/status?handle=${encodeURIComponent(handle ?? "")}`
      : (res.statusUrl ?? `${res.desk?.replace(/\/+$/, "")}/list`);
    const want = typeof res === "string" ? handle : res.handle;
    if (!want) throw new Error("nothing to wait on: this response has no payment handle");
    const deadline = Date.now() + this.cfg.approvalTimeoutMs!;
    while (Date.now() < deadline) {
      const r = await f(url).catch(() => null);
      if (!r?.ok) {
        // A desk /list fallback needs the portal key, so it 403s for a buyer.
        // That is correct behaviour, not a bug to work around.
        if (url.endsWith("/list")) throw new Error(
          "cannot poll the desk for status — pass the response from get(), which carries statusUrl");
        await new Promise((res2) => setTimeout(res2, this.cfg.pollMs));
        continue;
      }
      const rec: any = await r.json().catch(() => null);
      const found = Array.isArray(rec) ? rec.find((x) => x.id === want) : rec;
      if (found && classifyStatusRecord(found) !== "waiting") return found;
      await new Promise((res2) => setTimeout(res2, this.cfg.pollMs));
    }
    return null;
  }
}

/**
 * A signed intent: proof the request came from the real agent key, so a random
 * visitor cannot spam the approval desk with pending payments.
 */
function signIntent(url: string, reqs: any, key: Keypair) {
  const payload = `${url}|${reqs.maxAmountRequired}|${reqs.vault}|${Date.now()}`;
  return { payload, signature: Buffer.from(key.sign(Buffer.from(payload))).toString("base64") };
}

function parseRequirements(header: string | null) {
  if (!header) return null;
  try { return JSON.parse(header); } catch { return null; }
}
