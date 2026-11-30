// Door subscriptions — the first revenue line: paydlux sets up and operates a
// 402 payment door (the open-source `paydlux sell` gateway on the customer's
// own box, custody stays theirs) for a monthly fee paid on-chain.
//
// Mounts onto the live check server at /door and /door/status — same host,
// same OrderBook + verifyIncomingPayment primitives the checker already
// regression-suits. A subscription is nothing magic: a verified payment with
// this order's memo buys 30 days; expiry and renewals are visible on /stats
// and in this file's JSON. Launch pricing is enforced by slot count, in code:
// while fewer than `launchSlots` subscriptions are active, the issued order
// carries the launch price; the 6th pays list. No countdown timers, no fake
// banners — the scarcity is the thing the ledger will show.
//
// Fulfilment during launch is deliberately manual and the page says so: a
// human (the founder) sets the door up within one business day. The code's
// job is to never take money for something it lied about.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { OrderBook, verifyIncomingPayment, type Network } from "./receive.js";

export const SUB_DAYS = 30;
export type DoorConfig = {
  payee: string;
  network: Network;
  launchPrice: string;   // decimal XLM while launch slots remain
  listPrice: string;     // decimal XLM once they don't
  launchSlots: number;
  subsFile?: string;     // persistence; default: memory only (tests)
  fetchJson?: (url: string) => Promise<{ status: number; body: any } | null>;
};

export type Sub = { id: string; email: string; url: string; paidThrough: number; lastTx: string; createdAt: number };
type DoorOrder = { id: string; memo: string; claim: string; email: string; url: string; price: string; createdAt: number };

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function loadSubs(file?: string): Sub[] {
  if (!file || !existsSync(file)) return [];
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(j) ? j.filter((s: any) => typeof s?.id === "string" && typeof s?.email === "string") : [];
  } catch { return []; }
}

export function createDoorHandler(cfg: DoorConfig) {
  const book = new OrderBook(3600);
  const subs = loadSubs(cfg.subsFile);
  const orders = new Map<string, DoorOrder>();
  const save = () => {
    if (!cfg.subsFile) return;
    try {
      if (path.dirname(cfg.subsFile)) mkdirSync(path.dirname(cfg.subsFile), { recursive: true });
      writeFileSync(cfg.subsFile, JSON.stringify(subs));
    } catch { /* persistence is best-effort; never take the API down */ }
  };
  const sweep = () => {
    const cut = Date.now() - 3600_000;
    for (const [id, o] of orders) if (o.createdAt < cut) orders.delete(id);
  };
  const activeSubs = () => subs.filter((s) => s.paidThrough > Date.now());
  const priceNow = () => (activeSubs().length < cfg.launchSlots ? cfg.launchPrice : cfg.listPrice);
  const findSub = (email: string) => subs.find((s) => s.email === email);
  const terms = (o?: DoorOrder) => ({
    scheme: "stellar-exact", network: `stellar:${cfg.network}`,
    maxAmountRequired: o?.price ?? priceNow(), payTo: cfg.payee,
    token: { code: "XLM", issuer: null }, mode: "door-subscription",
    memo: o?.memo, order: o?.id, claim: o?.claim,
    maxTimeoutSeconds: 3600, version: "1",
    note: "one month of paydlux door service - setup and operation by a human, custody stays yours",
  });

  /** returns true if the request was a door request (handled here). */
  const handle = async function (req: IncomingMessage, res: ServerResponse,
    url: URL, send: (code: number, body: any, extra?: Record<string, string>) => void, body: any): Promise<boolean> {
    const p = url.pathname;
    if (p !== "/door" && p !== "/door/status") return false;
    sweep();

    // ---- status: is my door paid up, and what does renewal cost? ----
    if (p === "/door/status") {
      const email = String(url.searchParams.get("email") ?? "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { send(400, { error: "bad_request", hint: "GET /door/status?email=you@…" }); return true; }
      const s = findSub(email);
      if (!s) { send(404, { error: "no_subscription", hint: "POST /door {\"url\":\"https://your-api\",\"email\":\"you@…\"} to open one" }); return true; }
      const active = s.paidThrough > Date.now();
      send(200, {
        id: s.id, url: s.url, active, paid_through: iso(s.paidThrough),
        days_left: Math.max(0, Math.ceil((s.paidThrough - Date.now()) / DAY)),
        renew: { how: "POST /door {\"url\":…, \"email\":…} again — payment extends 30 days from paid_through", price: priceNow() + " XLM" },
        proof: { last_tx: s.lastTx, verify: `https://horizon${cfg.network === "public" ? "" : "-testnet"}.stellar.org/transactions/${s.lastTx}` },
      });
      return true;
    }

    // ---- paid delivery: verified payment creates/extends the subscription ----
    const tx = url.searchParams.get("tx");
    const asked = url.searchParams.get("order");
    const claim = url.searchParams.get("claim");
    if (tx && asked) {
      const order = book.get(asked);
      const dOrder = orders.get(asked);
      if (!order || !dOrder) { send(400, { error: "unknown_order", hint: "POST /door first, then pay, then retry with ?tx=" }); return true; }
      // Claim gate before any ledger-shaped answer (same race defence as /check).
      const x = Buffer.from(String(claim ?? "")), y = Buffer.from(dOrder.claim);
      if (x.length !== y.length || !timingSafeEqual(x, y)) { send(403, { error: "claim_required", hint: "the claim came back in the POST /door 402 response and is not on the ledger" }); return true; }
      if (order.redeemedTx) { send(409, { error: "order_already_paid", tx: order.redeemedTx }); return true; }
      if (book.isSpent(tx)) { send(409, { error: "payment_already_used" }); return true; }
      const v = await verifyIncomingPayment(tx, {
        payee: cfg.payee, amount: dOrder.price, asset: { code: "XLM" },
        memo: order.memo, from: order.buyer, network: cfg.network,
      }, cfg.fetchJson);
      if (!v.ok) { send(202, { error: "not_paid_yet", reason: v.reason, order: order.id, memo: order.memo }); return true; }
      book.markSpent(tx, order.id);
      const now = Date.now();
      let s = findSub(dOrder.email);
      if (s) { s.paidThrough = Math.max(now, s.paidThrough) + SUB_DAYS * DAY; s.lastTx = v.tx; s.url = dOrder.url; }
      else {
        s = { id: "door_" + randomBytes(5).toString("hex"), email: dOrder.email, url: dOrder.url,
              paidThrough: now + SUB_DAYS * DAY, lastTx: v.tx, createdAt: now };
        subs.push(s);
      }
      save();
      send(200, {
        data: { subscription: { id: s.id, email: s.email, url: s.url, active: true, paid_through: iso(s.paidThrough), days: SUB_DAYS } },
        next: "a human sets your door up within one business day and answers by email — during launch, setup is manual on purpose",
        receipt: "sub_" + s.id.slice(5) + "_" + iso(s.paidThrough),
        proof: { tx: v.tx, amount: v.amount, paidAt: v.paidAt, from: v.from, ledger: v.ledger,
          verify: `curl https://horizon${cfg.network === "public" ? "" : "-testnet"}.stellar.org/transactions/${v.tx}` },
      }, { "x-payment-response": JSON.stringify({ tx: v.tx, ledger: v.ledger }) });
      return true;
    }
    if (asked) {
      const order = book.get(asked);
      const dOrder = orders.get(asked);
      if (!order || !dOrder) { send(404, { error: "unknown_order" }); return true; }
      const x = Buffer.from(String(claim ?? "")), y = Buffer.from(dOrder.claim);
      if (x.length !== y.length || !timingSafeEqual(x, y)) { send(403, { error: "claim_required" }); return true; }
      if (order.redeemedTx) { send(200, { paid: true, tx: order.redeemedTx }); return true; }
      send(202, { paid: false, order: order.id, memo: order.memo, reason: "no payment seen for this order yet" });
      return true;
    }

    // ---- POST /door: open (or renew) a subscription order ----
    if (req.method !== "POST" || typeof body?.email !== "string" || typeof body?.url !== "string"
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) || !/^https?:\/\/.+/i.test(body.url.trim()) || body.url.length > 2048) {
      send(400, { error: "bad_request", hint: 'POST /door {"url":"https://your-api","email":"you@…"}' });
      return true;
    }
    const email = body.email.trim().toLowerCase();
    const target = body.url.trim();
    const renewal = findSub(email);
    if (!renewal && activeSubs().length >= cfg.launchSlots + 1000) { send(503, { error: "waitlist_only" }); return true; }
    const order = book.issue(priceNow(), { code: "XLM" });
    const claimSecret = randomBytes(12).toString("hex");
    orders.set(order.id, { id: order.id, memo: order.memo, claim: claimSecret, email, url: target, price: order.amount, createdAt: Date.now() });
    const t = terms(orders.get(order.id));
    send(402, {
      error: "payment_required",
      service: "paydlux door — a 402 payment door in front of your API, set up and operated for you",
      subscription: renewal ? `renewing ${renewal.id} (+30 days)` : "new subscription — a human sets your door up within one business day",
      price_now: priceNow() + " XLM per 30 days",
      launch: { price: cfg.launchPrice, list: cfg.listPrice, slots: cfg.launchSlots, active: activeSubs().length, note: "while active subs < slots, the order carries the launch price" },
      how: `pay the terms below with this order's memo, then GET /door?order=${order.id}&tx=<hash>&claim=${claimSecret}`,
      ...t,
    }, { "x-payment": JSON.stringify(t) });
    return true;
  };
  return Object.assign(handle, {
    summary: () => ({
      active_subscriptions: activeSubs().length, launch_slots: cfg.launchSlots,
      launch_price: cfg.launchPrice, list_price: cfg.listPrice, subscription_days: SUB_DAYS,
    }),
  });
}
