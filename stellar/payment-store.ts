/**
 * P0.1 — Durable payment state and idempotency (docs/PRODUCTION-ROADMAP.md).
 *
 * Until this file, every payment, reservation and approval lived only in one
 * process's memory: restart the server while a human was deciding, and the
 * pending payment — and its budget reservation — was gone. PRODUCTION-SPEC §6
 * demands a durable record with a stable ID, an idempotency key, and recovery
 * of pending/UNKNOWN payments on startup; PDLX-INV-13 says a restart cannot
 * erase any of it.
 *
 * Single-instance mode only, per the spec: SQLite with WAL, one writer.
 * A second live writer against the same file is REFUSED at open (heartbeat
 * row + live-pid probe), not silently allowed to double-count the budget.
 * Stale heartbeats from dead processes are taken over — that IS crash
 * recovery. Multi-instance needs the shared-store work; nothing here claims
 * multi-instance safety.
 *
 * Money rules inherited from rounds 3-5, now durable:
 *  - parked approvals have NO expiry (expires_at NULL) until decide();
 *  - UNKNOWN is non-terminal: it keeps its reservation until reconciliation;
 *  - a duplicate idempotency key with a DIFFERENT payload is a conflict, not
 *    a replay — refusing is cheaper than buying twice on a client bug.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, statSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { RECONCOGNISED_PAYMENT_OPS } from "./op-set.ts";

export type PayState =
  | "RECEIVED" | "VALIDATED" | "RESERVED" | "AWAITING_APPROVAL" | "READY_TO_SUBMIT"
  | "SUBMITTED" | "CONFIRMED" | "RECONCILED"
  | "DENIED" | "FAILED_DEFINITIVE" | "CANCELLED_DEFINITIVE" | "EXPIRED_DEFINITIVE"
  | "UNKNOWN";

/** Non-terminal: the money's fate is unsettled, so the budget stays held. */
export const OPEN_STATES: PayState[] = ["RECEIVED", "VALIDATED", "RESERVED", "AWAITING_APPROVAL", "READY_TO_SUBMIT", "SUBMITTED", "UNKNOWN"];
const OPEN_SQL = `(${OPEN_STATES.map(() => "?").join(",")})`;

export class IdempotencyConflict extends Error {}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Default key when the caller brings none: same seller, same body, same vault = same purchase. */
export function deriveIdemKey(url: string, body: string | undefined, vaultAddress: string): string {
  return `auto:${sha(`${url}\n${body ?? ""}\n${vaultAddress}`)}`;
}

export class PaymentStore {
  private db: DatabaseSync;
  readonly path: string;

  constructor(path: string, opts?: { network?: "public" | "testnet" }) {
    this.path = path;
    const fresh = !existsSync(path);
    // §10: file permissions on the state store — it holds purchase history.
    if (!fresh) {
      const mode = statSync(path).mode & 0o777;
      if (mode & 0o077)
        throw new Error(`${path} is readable/writable by others (mode ${mode.toString(8)}). Fix it first:  chmod 600 ${path}`);
    }
    this.db = new DatabaseSync(path);
    if (fresh) { try { chmodSync(path, 0o600); } catch { /* best effort; checked next open */ } }
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY, idem_key TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
        state TEXT NOT NULL, account TEXT, amount REAL, asset TEXT, url TEXT,
        handle TEXT, status_url TEXT, tx_hash TEXT, result_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations (
        id TEXT PRIMARY KEY, payment_id TEXT NOT NULL REFERENCES payments(id),
        account TEXT NOT NULL, amount REAL NOT NULL,
        state TEXT NOT NULL,           /* held | parked | decided | released */
        expires_at INTEGER,            /* NULL = parked: no expiry until decide() */
        created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS res_open ON reservations(account, state);
    `);
    const v = this.db.prepare("SELECT v FROM meta WHERE k='schema'").get() as { v: string } | undefined;
    if (!v) this.db.prepare("INSERT INTO meta VALUES ('schema','1')").run();
    else if (v.v !== "1") throw new Error(`payment store: schema ${v.v} not supported by this build`);
    // Which ledger this book belongs to. The export stamps explorer links and
    // --verify asks the right Horizon with it; a book that was told one
    // network and is now handed another is refused, not quietly re-labelled.
    if (opts?.network) {
      const cur = this.db.prepare("SELECT v FROM meta WHERE k='network'").get() as { v: string } | undefined;
      if (!cur) this.db.prepare("INSERT INTO meta VALUES ('network',?)").run(opts.network);
      else if (cur.v !== opts.network)
        throw new Error(`${path} was opened before for network '${cur.v}', not '${opts.network}' — refusing to mix ledgers in one book`);
    }
    this.takeWriterHeartbeat();
  }

  /** Single-writer rule: refuse a second LIVE process on the same file. */
  private takeWriterHeartbeat() {
    const me = process.pid;
    const row = this.db.prepare("SELECT v FROM meta WHERE k='writer'").get() as { v: string } | undefined;
    if (row) {
      try {
        const { pid } = JSON.parse(row.v) as { pid: number };
        if (pid > 0 && pid !== me) { process.kill(pid, 0); throw new Error("alive"); }
      } catch (e) {
        if (e instanceof Error && e.message === "alive")
          throw new Error(`payment store ${this.path} is already opened by live process ${JSON.parse(row.v).pid}; refusing a second writer (multi-instance needs the shared-store work — see PRODUCTION-SPEC §10)`);
        /* pid dead → stale heartbeat, this is crash recovery */
      }
    }
    this.heartbeat();
  }
  heartbeat() {
    this.db.prepare("INSERT INTO meta(k,v) VALUES('writer',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .run(JSON.stringify({ pid: process.pid, at: Date.now() }));
  }
  close() {
    // A CLEAN close frees the writer slot; only a crash leaves a heartbeat
    // (which the next process legitimately takes over after probing the pid).
    try { this.db.prepare("INSERT INTO meta(k,v) VALUES('writer','{\"pid\":0,\"at\":0}') ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(); } catch { /* dying anyway */ }
    this.db.close();
  }

  /**
   * The atomic front door of a purchase. BEGIN IMMEDIATE so two concurrent
   * buys serialise exactly like the in-process mutex the reservation book is.
   * Replay of the same key+payload returns the ORIGINAL payment (and creates
   * no second reservation); same key, different payload is a conflict.
   */
  beginBuy(o: { idemKey: string; payloadSeed: string; account: string; amount: number; asset?: string; url?: string }) {
    const payload_hash = sha(o.payloadSeed);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prev = this.db.prepare("SELECT * FROM payments WHERE idem_key=?").get(o.idemKey) as any;
      if (prev) {
        this.db.exec("COMMIT");
        if (prev.payload_hash !== payload_hash)
          throw new IdempotencyConflict(`idempotency key "${o.idemKey}" already belongs to a different purchase (${prev.id}); refusing to reuse it — this is a client bug or a replay, and guessing which is more expensive than not buying`);
        return { duplicate: true as const, payment: prev as PaymentRow };
      }
      const now = Date.now(), id = randomUUID(), resId = randomUUID();
      this.db.prepare(`INSERT INTO payments(id,idem_key,payload_hash,state,account,amount,asset,url,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, o.idemKey, payload_hash, "RECEIVED", o.account, o.amount, o.asset ?? null, o.url ?? null, now, now);
      this.db.prepare("INSERT INTO reservations(id,payment_id,account,amount,state,expires_at,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(resId, id, o.account, o.amount, "held", null, now);
      this.db.exec("COMMIT");
      return { duplicate: false as const, paymentId: id, reservationId: resId };
    } catch (e) { try { this.db.exec("ROLLBACK"); } catch { /* already gone */ } throw e; }
  }

  /** Guarded state move: succeeds only from one of `from`. False = illegal/stale. */
  transition(id: string, to: PayState, from: PayState[], extra?: Partial<Pick<PaymentRow, "handle" | "status_url" | "tx_hash" | "result_json">>) {
    const sets = ["state=?", "updated_at=?", ...Object.keys(extra ?? {}).map((k) => `${k}=?`)];
    const vals: (string | number | null)[] = [to, Date.now(), ...Object.values(extra ?? {}) as (string | null)[], id, ...from];
    const r = this.db.prepare(`UPDATE payments SET ${sets.join(",")} WHERE id=? AND state IN (${from.map(() => "?").join(",")})`).run(...vals);
    return r.changes === 1;
  }

  /** Durable park: the handle identifies the payment; its reservation loses
   *  its expiry until decide(). (One door: setHandle — no half-states.) */
  setHandle(paymentId: string, handle: string | null | undefined, statusUrl: string | null | undefined) {
    this.db.prepare("UPDATE payments SET handle=?, status_url=?, updated_at=? WHERE id=?").run(handle ?? null, statusUrl ?? null, Date.now(), paymentId);
    this.db.prepare("UPDATE reservations SET state='parked', expires_at=NULL WHERE payment_id=? AND state='held'").run(paymentId);
  }
  /** Decision arrived: a fresh grace TTL starts; ledger takes over after it.
   *  "SUBMITTED" is the honest outcome when the SELLER reports a tx hash:
   *  the hash is a claim, so the row lands in SUBMITTED carrying it, and
   *  CONFIRMED comes only from reconcileStore — proof from the ledger. */
  decide(handle: string, graceMs: number, outcome: PayState, txHash?: string) {
    const p = this.db.prepare("SELECT r.id rid, p.id pid FROM payments p JOIN reservations r ON r.payment_id=p.id WHERE p.handle=? AND r.state IN ('held','parked')").get(handle) as any;
    if (!p) return false;
    this.db.prepare("UPDATE reservations SET state='decided', expires_at=? WHERE id=?").run(Date.now() + graceMs, p.rid);
    if (outcome === "CONFIRMED" || outcome === "DENIED" || outcome === "FAILED_DEFINITIVE")
      this.db.prepare(`UPDATE payments SET state=?, updated_at=? WHERE id=? AND state IN ('AWAITING_APPROVAL','SUBMITTED','UNKNOWN')`).run(outcome, Date.now(), p.pid);
    else if (outcome === "SUBMITTED")
      this.db.prepare(`UPDATE payments SET state='SUBMITTED', tx_hash=?, updated_at=? WHERE id=? AND state='AWAITING_APPROVAL'`).run(txHash ?? null, Date.now(), p.pid);
    return true;
  }
  release(reservationId: string) {
    this.db.prepare("UPDATE reservations SET state='released', expires_at=NULL WHERE id=?").run(reservationId);
  }
  releaseForPayment(paymentId: string) {
    this.db.prepare("UPDATE reservations SET state='released', expires_at=NULL WHERE payment_id=? AND state IN ('held','parked','decided')").run(paymentId);
  }

  /** What the budget arithmetic must still count for an account, NOW. */
  heldTotalFor(account: string, now = Date.now()): number {
    const rows = this.db.prepare(
      `SELECT amount, expires_at FROM reservations WHERE account=? AND state IN ('held','parked','decided')`).all(account) as { amount: number; expires_at: number | null }[];
    return rows.reduce((s, r) => s + (r.expires_at === null || r.expires_at > now ? r.amount : 0), 0);
  }

  /** PDLX-INV-13: everything a restart must not have erased. */
  recoverPending(): PaymentRow[] {
    return this.db.prepare(`SELECT * FROM payments WHERE state IN ${OPEN_SQL} ORDER BY created_at`).all(...OPEN_STATES) as unknown as PaymentRow[];
  }
  /** Durable parked (handle, status_url) pairs still open — for book re-seeding. */
  recoverParked(): { handle: string; statusUrl: string | null; account: string; amount: number }[] {
    return this.db.prepare(
      `SELECT p.handle handle, p.status_url statusUrl, r.account account, r.amount amount
       FROM payments p JOIN reservations r ON r.payment_id=p.id
       WHERE r.state IN ('held','parked') AND p.state IN ${OPEN_SQL} AND p.handle IS NOT NULL`).all(...OPEN_STATES) as unknown as { handle: string; statusUrl: string | null; account: string; amount: number }[];
  }
  /**
   * The COMPLETE startup set: every open payment with a live reservation,
   * parked or not, handle present or not. recoverParked()'s `handle IS NOT
   * NULL` filter was a hole: a crash between beginBuy (reservation written)
   * and setHandle left a durable hold that no restart ever restored, so the
   * in-memory book under-counted and the budget re-admitted the money. The
   * restart must see what the dead process still owed — full stop.
   */
  recoverOpen(): { paymentId: string; reservationId: number; handle: string | null; statusUrl: string | null; account: string; amount: number; state: "held" | "parked" | "decided"; expiresAt: number | null }[] {
    // Round-6 (auditor P0-3), the WHOLE truth: every reservation the store
    // still counts is one the restart must count too — held, parked, and
    // DECIDED inside its grace (approved awaiting the ledger; denied awaiting
    // the grace's end). heldTotalFor() counts all three, so a recovery that
    // filters any of them lets the in-memory book under-count exactly the
    // window where double-spend is possible. Note the decided rows carry NO
    // payment-state filter: a DENIED payment's grace exists whether or not
    // its payment row is terminal. The reservation state is the source of truth.
    return this.db.prepare(
      `SELECT p.id paymentId, r.id reservationId, p.handle handle, p.status_url statusUrl, r.account account, r.amount amount,
              r.state state, r.expires_at expiresAt
       FROM payments p JOIN reservations r ON r.payment_id=p.id
       WHERE r.state IN ('held','parked')
          OR (r.state = 'decided' AND r.expires_at > ?)
       ORDER BY r.created_at`).all(Date.now()) as unknown as
      { paymentId: string; reservationId: number; handle: string | null; statusUrl: string | null; account: string; amount: number; state: "held" | "parked" | "decided"; expiresAt: number | null }[];
  }
  findByIdem(key: string): PaymentRow | undefined { return this.db.prepare("SELECT * FROM payments WHERE idem_key=?").get(key) as any; }
  get(id: string): PaymentRow | undefined { return this.db.prepare("SELECT * FROM payments WHERE id=?").get(id) as any; }
  /** Rows a reconciliation engine must resolve: submitted/unknown with a hash. */
  /** P1.3: parked (waiting on a human) payments older than the cutoff —
   *  the stale-approval alert's query. */
  agedParked(olderThanMs: number): PaymentRow[] {
    return this.db.prepare(`SELECT * FROM payments WHERE state = 'AWAITING_APPROVAL' AND updated_at < ? ORDER BY updated_at`)
      .all(Date.now() - olderThanMs) as unknown as PaymentRow[];
  }

  unreconciled(): PaymentRow[] {
    return this.db.prepare(`SELECT * FROM payments WHERE state IN ('SUBMITTED','UNKNOWN') ORDER BY created_at`).all() as unknown as PaymentRow[];
  }
}

/**
 * P0.3/P1.3 — the reconciliation engine. For every SUBMITTED/UNKNOWN payment
 * carrying a transaction hash, ask the ledger (not the seller, not the agent)
 * whether that transaction exists. It does → CONFIRMED; the ledger takes
 * over counting and the provisional hold's job is done. A 404 changes
 * NOTHING: Horizon can lag, a 404 today does not make tomorrow's money
 * un-spent — UNKNOWN keeps its hold until positive proof arrives. An engine
 * that resolves absence into failure is how double-spends are born.
 */
export async function reconcileStore(
  store: PaymentStore, network: "public" | "testnet", fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const base = network === "public" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
  const settled: string[] = [];
  for (const p of store.unreconciled()) {
    if (!p.tx_hash) continue; // no hash to prove with: hold stays (correctly) until the ledger tells us
    try {
      const r = await fetchFn(`${base}/transactions/${p.tx_hash}`);
      if (!r.ok) continue; // absence changes nothing (see above)
      // Existence alone is not settlement: a fabricated or recycled hash is a
      // real transaction. The ledger must show THIS payment — from our
      // account, this amount, this asset, in a transaction that SUCCEEDED.
      // Without the money's identity there is nothing to match against;
      // hold (never confirm) rather than trust a bare hash.
      const body = await r.json().catch(() => null) as any;
      // Round-6 P1 (auditor): explicit success, fail-closed. A missing or
      // malformed `successful` field is NOT "not-failed" — same rule
      // submit-verdict.ts already applies: only the ledger SAYING true is a yes.
      if (!body || body.successful !== true) continue;
      if (p.account === null || p.amount === null || p.asset === null) continue;
      const ops = await fetchFn(`${base}/transactions/${p.tx_hash}/operations?limit=200`);
      if (!ops.ok) continue; // cannot see the money's identity: hold, never guess
      const records = ((await ops.json().catch(() => null)) as any)?._embedded?.records ?? [];
      const code = String(p.asset).split(":")[0];
      const issuer = String(p.asset).split(":")[1];
      // P0.6: the ledger-side recognises the SAME money rule as every other
      // verifier, from ONE stated list (op-set.ts). Clawback (the issuer
      // seizing, not us paying) and strict-send (the payee's received amount
      // is unknown) left the set: neither is the payment an approval certifies.
      const matches = records.some((o: any) =>
        RECONCOGNISED_PAYMENT_OPS.includes(o.type) &&
        (o.from ?? o.source_account) === p.account &&
        Math.abs(Number(o.amount ?? o.num ?? NaN) - Number(p.amount)) < 1e-7 &&
        (code === "XLM" && o.asset_type === "native" ||
         (o.asset_code === code && (issuer === undefined || o.asset_issuer === issuer))));
      if (!matches) continue; // the hash names something, just not OUR payment
      if (store.transition(p.id, "CONFIRMED", ["SUBMITTED", "UNKNOWN"], { tx_hash: p.tx_hash })) {
        store.releaseForPayment(p.id); // the ledger counts it now; the provisional hold's job is done
        settled.push(p.id);
      }
    } catch { /* unreachable ledger is a reason to HOLD, never to guess */ }
  }
  return settled;
}

export interface PaymentRow {
  id: string; idem_key: string; payload_hash: string; state: PayState;
  account: string | null; amount: number | null; asset: string | null; url: string | null;
  handle: string | null; status_url: string | null; tx_hash: string | null; result_json: string | null;
  created_at: number; updated_at: number;
}
