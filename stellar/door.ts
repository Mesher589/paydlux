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
  launchPrice?: string;  // fixed decimal XLM while launch slots remain (legacy/tests)
  listPrice?: string;    // fixed decimal XLM once they don't
  launchUsd?: number;    // USD-pegged: the order carries $launchUsd worth of XLM,
  listUsd?: number;      // computed at the live rate the moment the order opens.
  launchSlots: number;
  subsFile?: string;     // persistence; default: memory only (tests)
  fetchJson?: (url: string) => Promise<{ status: number; body: any } | null>;
  fetchUsdRate?: () => Promise<number | null>;  // XLM/USD; default CoinGecko
};

async function coinGeckoUsdPerXlm(): Promise<number | null> {
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd",
      { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const j: any = await r.json();
    const n = Number(j?.stellar?.usd);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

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
  // USD-pegged pricing: the ledger amount is computed at order-open time from
  // the live XLM/USD rate, rounded UP so we never earn less than the sticker.
  // If the rate feed is down we refuse to open an order rather than price blind.
  let rateCache: { usd: number; at: number } | null = null;
  const pegged = cfg.launchUsd != null && cfg.listUsd != null;
  const priceNow = async (): Promise<{ xlm: string; usd?: number; rate?: number } | null> => {
    if (!pegged) return { xlm: activeSubs().length < cfg.launchSlots ? String(cfg.launchPrice) : String(cfg.listPrice) };
    const usd = activeSubs().length < cfg.launchSlots ? cfg.launchUsd! : cfg.listUsd!;
    if (!rateCache || Date.now() - rateCache.at > 600_000) {
      const n = await (cfg.fetchUsdRate ?? coinGeckoUsdPerXlm)().catch(() => null);
      if (n) rateCache = { usd: n, at: Date.now() };
    }
    if (!rateCache) return null;
    const xlm = Math.ceil(usd / rateCache.usd * 10000) / 10000;
    return { xlm: xlm.toFixed(4), usd, rate: rateCache.usd };
  };
  const findSub = (email: string) => subs.find((s) => s.email === email);
  const terms = (priceXlm: string, o?: DoorOrder) => ({
    scheme: "stellar-exact", network: `stellar:${cfg.network}`,
    maxAmountRequired: o?.price ?? priceXlm, payTo: cfg.payee,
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
        renew: pegged
          ? { how: "POST /door {\"url\":…, \"email\":…} again — payment extends 30 days from paid_through",
              price: `US$${activeSubs().length < cfg.launchSlots ? cfg.launchUsd : cfg.listUsd} in XLM, computed at the live rate when the order opens` }
          : { how: "POST /door {\"url\":…, \"email\":…} again — payment extends 30 days from paid_through", price: (activeSubs().length < cfg.launchSlots ? cfg.launchPrice : cfg.listPrice) + " XLM" },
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
    const pr = await priceNow();
    if (!pr) { send(503, { error: "price_feed_unavailable", hint: "the XLM/USD rate feed is unreachable — we refuse to price an order blind, try again shortly" }); return true; }
    const order = book.issue(pr.xlm, { code: "XLM" });
    const claimSecret = randomBytes(12).toString("hex");
    orders.set(order.id, { id: order.id, memo: order.memo, claim: claimSecret, email, url: target, price: order.amount, createdAt: Date.now() });
    const t = terms(pr.xlm, orders.get(order.id));
    send(402, {
      error: "payment_required",
      service: "paydlux door — a 402 payment door in front of your API, set up and operated for you",
      subscription: renewal ? `renewing ${renewal.id} (+30 days)` : "new subscription — a human sets your door up within one business day",
      price_now: order.amount + " XLM per 30 days" + (pr.usd ? ` = US$${pr.usd} at ${pr.rate} USD/XLM, priced the moment this order opened` : ""),
      launch: { slots: cfg.launchSlots, active: activeSubs().length,
        ...(pegged ? { launch_usd: cfg.launchUsd, list_usd: cfg.listUsd, usd_per_xlm: pr.rate } : { price: cfg.launchPrice, list: cfg.listPrice }),
        note: "while active subs < slots, the order carries the launch price" },
      how: `pay the terms below with this order's memo, then GET /door?order=${order.id}&tx=<hash>&claim=${claimSecret}`,
      ...t,
    }, { "x-payment": JSON.stringify(t) });
    return true;
  };
  return Object.assign(handle, {
    summary: () => ({
      active_subscriptions: activeSubs().length, launch_slots: cfg.launchSlots, subscription_days: SUB_DAYS,
      ...(pegged
        ? { launch_usd: cfg.launchUsd, list_usd: cfg.listUsd, usd_per_xlm: rateCache?.usd ?? null }
        : { launch_price: cfg.launchPrice, list_price: cfg.listPrice }),
    }),
  });
}
