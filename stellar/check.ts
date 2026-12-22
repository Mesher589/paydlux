// check.paydlux.com — the metered endpoint-check API. POST a URL, pay $0.01
// (0.1 XLM) through Paydlux's own 402 door, get back a verified safety report
// of what that endpoint would demand from an agent before it pays.
//
// Built entirely from primitives that already carry regression suites:
//   OrderBook + verifyIncomingPayment (receive.ts) — the ledger is the only witness
//   probeEndpoint (endpoint-probe.ts)             — refuses what it cannot fully read
//
// The PROBE has always run after payment, and that stays true for the paid
// proof path. The free quick verdict (POST /free, 2026-11-30) is the deliberate
// exception: it turns a $0.07-lifetime paywall into a lead magnet, and the
// free-scanner abuse is bounded instead — hard per-IP and global daily caps,
// plus the verdict carries no receipt/proof, so the paid check remains the
// product (ledger-verifiable proof, x402 payment response).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { OrderBook, verifyIncomingPayment, type Network } from "./receive.js";
import { probeEndpoint, type Resolver, type Transport } from "./endpoint-probe.js";
import { createDoorHandler, type DoorConfig } from "./door.js";

// Waitlist capture for products that don't exist yet (/fixes/). The endpoint's
// whole job: validate an email, store it with its topic, never spam it. Same
// server so a landing page and its form can never drift to different hosts.
// Lives next to the funnel file so tests (and staging) point both at scratch.
function waitlistPathFor(funnelFile?: string): string {
  return path.join(path.dirname(path.resolve(funnelFile ?? "logs/check-funnel.json")), "waitlist.json");
}
function loadWaitlist(path: string): { email: string; topic: string; at: string }[] {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(j) ? j : [];
  } catch { return []; }
}

export const CHECK_PORT = 4026;
export const CHECK_HOST = "check.paydlux.com";
type FetchJson = (url: string) => Promise<{ status: number; body: any } | null>; // same seam shape as receive.ts
export type CheckConfig = {
  hostname: string;
  payee: string;
  network: Network;
  price: string;                        // decimal XLM string
  fetchJson?: FetchJson;                // ledger seam for tests
  probeResolve?: Resolver;              // DNS seam
  probeTransport?: Transport;           // probe network seam
  funnelFile?: string;                  // where funnel counters persist (default: memory only)
  freePerIpPerDay?: number;             // 0 disables the free tier entirely
  freeGlobalPerDay?: number;
  door?: DoorConfig;                    // when set, /door and /door/status answer on this server
  // Self-serve intake for the agent-money flagship: a five-field form on
  // paydlux.com/setup/ queues a provisioning request. No key material ever
  // touches this box — it records intent; the founder provisions the vault.
  launch?: { file: string; perIpPerDay?: number; globalPerDay?: number };
  // The email-gate on the free tier (2026-12-22). When an IP runs out of free
  // verdicts, a *verified* email (one-time link, the click IS the auth) buys
  // bonus free checks per day for a week. No dark patterns: the quota bonus is
  // real, the scarcity is the real quota, and emails live on this disk only.
  claim?: ClaimConfig;
};

export type ClaimConfig = {
  mail: (to: string, subject: string, body: string) => Promise<void>; // send seam — tests inject, prod wires Zoho
  claimsFile: string;
  unlocksFile: string;
  perIpPerDay?: number;   // link requests per IP per day (default 3)
  globalPerDay?: number;  // links sent per day, all IPs (default 30)
  bonusPerDay?: number;   // extra free verdicts per day while unlocked (default 5)
  unlockDays?: number;    // days the unlock lasts (default 7)
};

type Pending = { url: string; claim: string; createdAt: number; delivered?: boolean; ip?: string; ua?: string; host?: string };

// Funnel counters: opened vs paid vs free vs expired-abandoned. Persisted so
// a restart never erases the day's evidence of where the funnel leaks.
type FunnelState = {
  issued: number; delivered: number; free: number; freeBlocked: number; expired: number;
  day: string; freeToday: number; freeByIp: Record<string, number>;
};
const FUNNEL_ZERO: Omit<FunnelState, "day"> = {
  issued: 0, delivered: 0, free: 0, freeBlocked: 0, expired: 0, freeToday: 0, freeByIp: {},
};
const utcDay = () => new Date().toISOString().slice(0, 10);

// Stellar native XLM: the atomic unit is the stroop (1 XLM = 10^7). x402 V2
// wants `amount` as atomic token units — an integer string, never a float.
export function stroopsOf(xlm: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(xlm.trim());
  if (!m) return xlm; // never emit a half-parsed amount; echo what the caller gave
  const frac = (m[2] ?? "").padEnd(7, "0").slice(0, 7);
  return String(BigInt(m[1]) * 10_000_000n + BigInt(frac || "0"));
}
function loadFunnel(file?: string): FunnelState {
  const fresh: FunnelState = { ...FUNNEL_ZERO, day: utcDay() };
  if (!file || !existsSync(file)) return fresh;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (typeof j !== "object" || j === null) return fresh;
    return { ...fresh, ...j, freeByIp: typeof j.freeByIp === "object" && j.freeByIp ? j.freeByIp : {} };
  } catch { return fresh; }
}

export function startCheck(cfg: CheckConfig) {
  const book = new OrderBook(3600);
  const pending = new Map<string, Pending>();
  const funnel = loadFunnel(cfg.funnelFile);
  const waitlistFile = waitlistPathFor(cfg.funnelFile);
  const freeIpCap = cfg.freePerIpPerDay ?? 5;
  const freeGlobalCap = cfg.freeGlobalPerDay ?? 500;
  // Email-gate state: pending/used claim links, and per-IP unlocks. Raw emails
  // live only in claimsFile (0600-worthy disk data, never served, never in
  // events — events carry an irreversible hash, same as IPs).
  const claimCfg = cfg.claim;
  type Claim = { email: string; at: string; ip: string; token: string; status: "pending" | "verified" | "expired"; verifiedAt?: string; sentToday?: { day: string; n: number } };
  const readJson = <T>(file: string, fresh: T): T => {
    try { const j = JSON.parse(readFileSync(file, "utf8")); return j !== null && typeof j === "object" ? (j as T) : fresh; } catch { return fresh; }
  };
  const writeJson = (file: string, data: unknown) => {
    try { const d = path.dirname(file); if (d) mkdirSync(d, { recursive: true }); writeFileSync(file, JSON.stringify(data)); } catch { /* best effort, same as waitlist */ }
  };
  const claims: Claim[] = claimCfg ? readJson<Claim[]>(claimCfg.claimsFile, []).filter((c) => c && typeof c.email === "string" && typeof c.token === "string") : [];
  const unlocks = claimCfg ? readJson<Record<string, { emailHash: string; until: string }>>(claimCfg.unlocksFile, {}) : {};
  const saveClaims = () => { if (claimCfg) writeJson(claimCfg.claimsFile, claims); };
  const saveUnlocks = () => { if (claimCfg) writeJson(claimCfg.unlocksFile, unlocks); };
  const emailHash = (e: string) => createHash("sha256").update("paydlux-claim-v1|" + e).digest("hex").slice(0, 16);
  const unlockActive = (ip: string) => { const u = unlocks[ip]; return !!u && new Date(u.until).getTime() > Date.now(); };
  const saveFunnel = () => {
    if (!cfg.funnelFile) return;
    try {
      if (path.dirname(cfg.funnelFile)) mkdirSync(path.dirname(cfg.funnelFile), { recursive: true });
      writeFileSync(cfg.funnelFile, JSON.stringify(funnel));
    } catch { /* counters are diagnostics; a broken file must never take the API down */ }
  };
  const rollDay = () => {
    const d = utcDay();
    if (funnel.day !== d) { funnel.day = d; funnel.freeToday = 0; funnel.freeByIp = {}; saveFunnel(); }
  };
  // Bound to 127.0.0.1: the Cloudflare tunnel is the only writer of
  // x-forwarded-for, so behind this socket the header is the client's real IP.
  const clientIp = (req: IncomingMessage) =>
    String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.socket.remoteAddress || "unknown";
  const sweepPending = () => {
    const cut = Date.now() - 3600_000;
    for (const [id, p] of pending) {
      if (p.createdAt < cut) {
        pending.delete(id);
        if (!p.delivered) { funnel.expired++; saveFunnel(); logEvent({ e: "expire", order: id, ip: p.ip, ua: p.ua, host: p.host }); }
      }
    }
  };

  // Where do buyers walk away? That is the product question, so we keep our
  // OWN ledger of it, next to the funnel counters: one line per funnel event
  // (open/poll/paid/expire/free), with a HASHED ip and a coarse visitor class
  // (browser = a human, agent = code). Never a name, never a raw address,
  // never the full URL — host only. A broken log can never take the API down.
  const eventsFile = cfg.funnelFile ? path.join(path.dirname(cfg.funnelFile), "check-funnel-events.jsonl") : null;
  const ipTag = (ip: string) => createHash("sha256").update("paydlux-evtsalt-v1|" + ip).digest("hex").slice(0, 10);
  const uaClass = (ua: string): "browser" | "agent" | "other" => {
    if (/bot|spider|crawl|curl|wget|python|axios|node-fetch|got|undici|go-http|java|okhttp|httpx|reqwest|headless|grpc/i.test(ua)) return "agent";
    if (/^Mozilla\//.test(ua)) return "browser";
    return "other";
  };
  const hostOf = (u: string) => { try { return new URL(u).host; } catch { return "?"; } };
  const logEvent = (ev: Record<string, unknown>) => {
    if (!eventsFile) return;
    try {
      if (existsSync(eventsFile) && statSync(eventsFile).size > 8_000_000) return; // 8 MB ceiling; counters survive
      if (path.dirname(eventsFile)) mkdirSync(path.dirname(eventsFile), { recursive: true });
      appendFileSync(eventsFile, JSON.stringify({ t: new Date().toISOString().slice(0, 19), ...ev }) + "\n");
    } catch { /* diagnostics only */ }
  };

  // Delivery of a paid report is bound to a claim secret that ONLY appears
  // in the TLS 402 response — never on-chain. The memo is public ledger text:
  // anyone watching the vault's ops could read "memo=ord_…" off a stranger's
  // payment and race them to GET /check?order=…&tx=… to steal the report they
  // just paid for. A claim the ledger never saw makes that race unwinnable.
  const terms = (order?: { id: string; memo: string }, claim?: string) => ({
    scheme: "stellar-exact",
    network: `stellar:${cfg.network}`,
    maxAmountRequired: cfg.price,
    payTo: cfg.payee,
    token: { code: "XLM", issuer: null },
    mode: "metered-check",
    memo: order?.memo, order: order?.id, claim,
    maxTimeoutSeconds: 3600, version: "1",
    note: "is endpoint safe before your agent pays it; verified on the ledger",
  });

  // x402 V2 HTTP transport: the canonical PaymentRequired object lives in a
  // base64 JSON `PAYMENT-REQUIRED` header. Without it, a spec-compliant client
  // sees our 402 but cannot read what to pay — the x402-conformance suite
  // graded that P2-fail on 2026-12-14 (191 orders opened, 0 paid: agents read
  // our custom body only by accident). V1-style x-payment stays for our own
  // checkout page and existing agents — additive, never a swap. `claim`
  // deliberately never enters the header or offer: memo+order bind payment,
  // claim binds delivery.
  const x402Offer = (order?: { id: string; memo: string }, resourcePath = "/check") => {
    const pr = {
      x402Version: 2,
      resource: { url: `https://${cfg.hostname}${resourcePath}` },  // V2 ResourceInfo: object with url
      accepts: [{
        scheme: "exact",
        network: `stellar:${cfg.network}`,        // CAIP-2 namespace:reference
        amount: stroopsOf(cfg.price),             // atomic units (stroops), integer string
        asset: "native",                          // Stellar native XLM
        payTo: cfg.payee,
        maxTimeoutSeconds: 3600,
        extra: {
          paymentFlow: "upfront",                 // funds final on-ledger before the probe runs
          ...(order ? { memo: order.memo, order: order.id } : {}),
          pay: `send exactly ${cfg.price} XLM (native) to ${cfg.payee} with memo ${order?.memo ?? "<order memo>"} on stellar:${cfg.network}`,
          redeem: "GET /check?order=ID&tx=TX_HASH&claim=CLAIM (claim came from the 402 body)",
        },
      }],
    };
    return { pr, header: Buffer.from(JSON.stringify(pr)).toString("base64") };
  };

  // The pages live on BOTH paydlux.com and www.paydlux.com, and the browser
  // only lets a page read a cross-origin response if the header echoes the
  // page's EXACT origin — so we echo either of ours and stay silent to all
  // others (the old pin-to-bare-domain line broke checkout for www visitors).
  const pageCors = (rq: IncomingMessage): Record<string, string> => {
    const o = String(rq.headers.origin ?? "");
    return o === "https://paydlux.com" || o === "https://www.paydlux.com"
      ? { "access-control-allow-origin": o, "vary": "origin" } : {};
  };
  const door = cfg.door ? createDoorHandler({ ...cfg.door, network: cfg.network }) : null;
  const launchCfg = cfg.launch ?? null;
  const loadLaunch = (): any[] => {
    if (!launchCfg) return [];
    try { const j = JSON.parse(readFileSync(launchCfg.file, "utf8")); return Array.isArray(j) ? j : []; } catch { return []; }
  };

  const server = createServer(async (req, res) => {
    // The tunnel forwards plain HTTP too. Order+memo over http are stealable
    // — a watcher could pay for YOUR order and collect the report — so any
    // x-forwarded-proto: http (set by Cloudflare, not the client) is 301'd.
    if (req.headers["x-forwarded-proto"] === "http") {
      res.writeHead(301, { location: "https://" + (req.headers.host ?? cfg.hostname) + (req.url ?? "/"), "cache-control": "no-store" });
      res.end();
      return;
    }
    const send = (code: number, body: any, extra: Record<string, string> = {}) => {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
        "strict-transport-security": "max-age=31536000; includeSubDomains", ...extra });
      res.end(JSON.stringify(body));
    };
    if ((req.headers.host ?? "").split(":")[0] !== cfg.hostname) { send(403, { error: "wrong_host" }); return; }

    const url = new URL(req.url ?? "/", `http://${cfg.hostname}`);
    const p = url.pathname;
    // x402 discovery manifest (draft-hawkins §3.2, as the conformance suite P10
    // reads it — Ryan's field list, 2026-12-16). Built from the SAME offer object
    // the live 402 emits, so a price change and the manifest can never drift:
    // they ship in one deploy or not at all. Amount stays a string of base units.
    if (p === "/.well-known/x402") {
      const a = x402Offer().pr.accepts[0];
      send(200, { x402Version: 2, repository: "github.com/Mesher589/paydlux", resources: [{ url: `https://${cfg.hostname}`, accepts: [{ scheme: a.scheme, network: a.network, asset: a.asset, payTo: a.payTo, amount: a.amount }] }] });
      return;
    }
    if (p === "/terms") { send(200, terms()); return; }
    // Funnel counters, public and aggregate-only (no IPs, no URLs): the ONE
    // place we can see "orders opened but never paid" instead of guessing.
    if (p === "/stats") {
      rollDay();
      send(200, {
        service: "paydlux check", price: cfg.price + " XLM on stellar:" + cfg.network,
        free: { per_ip_per_day: freeIpCap, global_per_day: freeGlobalCap, used_today: funnel.freeToday },
        paid: { orders_opened: funnel.issued, reports_delivered: funnel.delivered, expired_unpaid: funnel.expired },
        free_reports_delivered: funnel.free, free_refused_limit: funnel.freeBlocked,
        ...(door ? { subscriptions: door.summary() } : {}),
        ...(launchCfg ? { launch: (() => { const t = new Date().toISOString().slice(0, 10); const l = loadLaunch();
          return { today: l.filter((r: any) => String(r.at).slice(0, 10) === t).length, total: l.length }; })() } : {}),
        waitlist_signups: loadWaitlist(waitlistFile).length,
        ...(claimCfg ? {
          claims: {
            links_sent: claims.length,
            verified: claims.filter((x) => x.status === "verified").length,
            active_unlocks: Object.values(unlocks).filter((u) => new Date(u.until).getTime() > Date.now()).length,
          },
        } : {}),
        docs: "https://paydlux.com/check/",
      }, pageCors(req)); // paydlux.com pages read the live free-quota & launch-slot counters
      return;
    }
    // The lead magnet: a quick verdict, free, rate-limited per IP. No claim,
    // no receipt, no ledger proof — that is what the paid path sells.
    if (p === "/free") {
      // The web form on paydlux.com/check/ calls this directly, so the page
      // origin must be allowed to read the verdict (simple-request pattern:
      // the form sends text/plain to stay preflight-free).
      const fcors = pageCors(req);
      if (req.method !== "POST") { send(400, { error: "bad_request", hint: 'POST /free with {"url": "https://…"}' }, fcors); return; }
      let raw = "";
      for await (const c of req) { raw += c; if (raw.length > 16_000) break; }
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      if (typeof body?.url !== "string" || body.url.length > 2048) {
        send(400, { error: "bad_request", hint: 'POST /free with {"url": "https://…"}' }, fcors); return;
      }
      rollDay();
      if (freeIpCap > 0) {
        const ip = clientIp(req);
        const unlocked = unlockActive(ip);
        const ipCap = freeIpCap + (unlocked ? claimCfg?.bonusPerDay ?? 5 : 0);
        if ((funnel.freeByIp[ip] ?? 0) >= ipCap || funnel.freeToday >= freeGlobalCap) {
          funnel.freeBlocked++; saveFunnel();
          logEvent({ e: "free_blocked", ip: ipTag(ip), ua: uaClass(String(req.headers["user-agent"] ?? "")), host: hostOf(body.url) });
          send(429, {
            error: "free_limit_exceeded", limit: `${ipCap} per IP per day`,
            ...(claimCfg ? {
              claim: `POST /claim {"email":"you@…"} — one click in your inbox unlocks ${claimCfg.bonusPerDay ?? 5} more per day for ${claimCfg.unlockDays ?? 7} days`,
            } : {}),
            buy: `POST /check {"url":"${body.url}"} pays ${cfg.price} XLM for a ledger-proven report`,
          }, fcors);
          return;
        }
        const report = await probeEndpoint(body.url, { resolve: cfg.probeResolve, transport: cfg.probeTransport });
        funnel.free++; funnel.freeToday++; funnel.freeByIp[ip] = (funnel.freeByIp[ip] ?? 0) + 1;
        saveFunnel();
        logEvent({ e: "free", ip: ipTag(ip), ua: uaClass(String(req.headers["user-agent"] ?? "")), host: hostOf(body.url), ...(unlocked ? { unlocked: true } : {}) });
        send(200, {
          data: { checked: body.url, report, tier: "free-quick" },
          note: "quick verdict — the paid check adds the ledger-verified receipt and an x402 payment response",
          buy: "POST /check {\"url\":…}",
        }, fcors);
        return;
      }
      send(429, { error: "free_tier_disabled", buy: "POST /check {\"url\":…}" }, fcors);
      return;
    }
    // A metered service whose front door answers 404 fails the one test the
    // x402 world runs on it: GET / must say Payment Required. This 402 is
    // self-describing (how to buy, what it costs) without issuing an order —
    // issuance stays POST-only by design.
    if (p === "/") {
      const v2 = x402Offer(undefined, "/");
      send(402, {
        error: "payment_required",
        service: "paydlux check — read a 402 endpoint's terms before your agent pays it",
        free: 'quick verdict, no payment: POST /free {"url":"https://target"} (5 per IP per day)',
        how: 'POST /check {"url":"https://target"} to open an order, pay the terms it returns, then GET /check?order=ID&tx=HASH&claim=CLAIM (claim came from the 402 response)',
        price: cfg.price + " XLM (native) on stellar:public",
        docs: "https://paydlux.com/check/",
        terms: "https://check.paydlux.com/terms",
        x402Version: 2, resource: v2.pr.resource, accepts: v2.pr.accepts,
      }, { "payment-required": v2.header });
      return;
    }
    if (p !== "/check") {
      if (p === "/waitlist") {
        const cors = pageCors(req);
        if (req.method !== "POST") { send(400, { error: "bad_request", hint: 'POST /waitlist {"email":"…","topic":"fixes"}' }, cors); return; }
        let raw = "";
        for await (const c of req) { raw += c; if (raw.length > 4000) break; }
        let body: any = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
        const email = String(body?.email ?? "").trim().toLowerCase();
        const topic = String(body?.topic ?? "").slice(0, 40) || "general";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { send(400, { error: "bad_request", hint: "a valid email is required" }, cors); return; }
        const list = loadWaitlist(waitlistFile);
        if (list.length >= 5000) { send(503, { error: "waitlist_full" }, cors); return; }
        const known = list.some((w) => w.email === email && w.topic === topic);
        if (!known) {
          list.push({ email, topic, at: new Date().toISOString() });
          try { if (path.dirname(waitlistFile)) mkdirSync(path.dirname(waitlistFile), { recursive: true }); writeFileSync(waitlistFile, JSON.stringify(list)); } catch { /* best effort */ }
        }
        send(200, { ok: true, count: list.length, note: known ? "already on this list" : `you are #${list.length} for "${topic}"` }, cors);
        return;
      }
      // Email-gate on the free tier. POST /claim {"email":…}: we mail a
      // one-time link; opening it (GET /claim/verify?token=…) authenticates
      // the address AND grants the bonus to the device that clicked — the
      // founder's list only ever gets emails that clicked. Answers are
      // identical whether the email is new, pending, or already unlocked:
      // no enumeration of who has claimed.
      if (p === "/claim") {
        const cors = pageCors(req);
        if (req.method !== "POST") { send(400, { error: "bad_request", hint: 'POST /claim {"email":"you@…"}' }, cors); return; }
        let raw = "";
        for await (const c of req) { raw += c; if (raw.length > 4000) break; }
        let body: any = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
        const email = String(body?.email ?? "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { send(400, { error: "bad_request", hint: "a valid email is required" }, cors); return; }
        if (!claimCfg) { send(503, { error: "claims_disabled" }, cors); return; }
        const ip = clientIp(req);
        const day = utcDay();
        const sentToday = claims.filter((c) => c.at.slice(0, 10) === day);
        if (sentToday.length >= (claimCfg.globalPerDay ?? 30)
          || sentToday.filter((c) => c.ip === ip).length >= (claimCfg.perIpPerDay ?? 3)) {
          send(429, { error: "claim_limit_exceeded" }, cors); return;
        }
        const known = claims.find((c) => c.email === email);
        if (known && known.status === "pending" && Date.now() - new Date(known.at).getTime() < 15 * 60_000) {
          send(200, { ok: true, note: "a link is already on its way — check spam too" }, cors); return;
        }
        const resend = known?.sentToday?.day === day ? known.sentToday.n : 0;
        if (resend >= 3) { send(429, { error: "claim_limit_exceeded", note: "too many links for this address today" }, cors); return; }
        const token = randomBytes(16).toString("hex");
        const link = `https://${CHECK_HOST}/claim/verify?token=${token}`;
        try {
          await claimCfg.mail(email, "Your paydlux unlock link",
            `You hit the free-check limit on paydlux.com.\n\n` +
            `Open this link on the device you were checking from: ${link}\n\n` +
            `One click verifies the address and unlocks ${claimCfg.bonusPerDay ?? 5} free quick verdicts per day for ${claimCfg.unlockDays ?? 7} days.\n\n` +
            `If you did not ask for this, ignore the email — nothing is unlocked and nothing is charged.\n` +
            `paydlux — read the terms before your agent pays.`);
        } catch { send(502, { error: "mail_failed", note: "the link could not be sent — try again later" }, cors); return; }
        if (known) Object.assign(known, { at: new Date().toISOString(), ip, token, status: "pending" as const, verifiedAt: undefined, sentToday: { day, n: resend + 1 } });
        else claims.push({ email, at: new Date().toISOString(), ip, token, status: "pending", sentToday: { day, n: 1 } });
        saveClaims();
        logEvent({ e: "claim_sent", ip: ipTag(ip), ua: uaClass(String(req.headers["user-agent"] ?? "")), email: emailHash(email) });
        send(200, { ok: true, note: "check your inbox (and spam) — one click unlocks the bonus" }, cors);
        return;
      }
      if (p === "/claim/verify") {
        const token = url.searchParams.get("token") ?? "";
        // constant-time compare without leaking lengths: hash both, compare digests
        const dig = (s: string) => createHash("sha256").update(s).digest();
        const c = claimCfg && token ? claims.find((x) => timingSafeEqual(dig(x.token), dig(token))) : undefined;
        const page = (code: number, title: string, note: string) => {
          res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
          res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width,initial-scale=1">`
            + `<body style="font:16px/1.6 system-ui;max-width:34rem;margin:12vh auto;padding:0 1.2rem;color:#111">`
            + `<h1 style="font-size:1.3rem">${title}</h1><p style="color:#555">${note}</p>`
            + `<p><a href="https://paydlux.com/check/" style="color:#0b7285">Run your next free check →</a></p></body>`);
        };
        if (!c) { page(404, "That link is not ours", "Either it was mistyped or it never existed. Ask for a fresh one on the check page."); return; }
        if (c.status !== "pending") { page(410, "That link was already used", "One click per email keeps the list real. If you changed device, request a fresh link on the check page."); return; }
        if (Date.now() - new Date(c.at).getTime() > 60 * 60_000) { c.status = "expired"; saveClaims(); page(410, "That link expired", "They are valid for one hour. Ask for a fresh one on the check page."); return; }
        const ip = clientIp(req);
        c.status = "verified"; c.verifiedAt = new Date().toISOString();
        // grant to the clicker AND to the device that asked (within the link's
        // hour): same person often clicks from another network or address
        // family (phone cellular vs laptop Wi-Fi) — both are theirs, the
        // email owner still controls every granted address.
        const until = new Date(Date.now() + (claimCfg!.unlockDays ?? 7) * 86_400_000).toISOString();
        unlocks[ip] = { emailHash: emailHash(c.email), until };
        if (c.ip !== ip && Date.now() - new Date(c.at).getTime() <= 60 * 60_000) unlocks[c.ip] = { emailHash: emailHash(c.email), until };
        saveClaims(); saveUnlocks();
        logEvent({ e: "claim_verified", ip: ipTag(ip), ua: uaClass(String(req.headers["user-agent"] ?? "")), email: emailHash(c.email) });
        page(200, "Unlocked — free checks are back on this device",
          `Your address is verified and this device now gets ${freeIpCap + (claimCfg!.bonusPerDay ?? 5)} free verdicts per day until the ${new Date(unlocks[ip].until).toISOString().slice(0, 10)}. No card, no subscription — the click was the whole signup.`);
        return;
      }
      // Flagship intake: /setup/ posts here. Validated, rate-limited, persisted
      // with the same primitives as the waitlist. Emails live on THIS disk only.
      if (p === "/launch" && launchCfg) {
        const cors = pageCors(req);
        if (req.method !== "POST") { send(400, { error: "bad_request", hint: 'POST /launch {"email","buys","cap_usd","platform"}' }, cors); return; }
        let raw = "";
        for await (const c of req) { raw += c; if (raw.length > 4000) break; }
        let body: any = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
        const email = String(body?.email ?? "").trim().toLowerCase();
        const buys = String(body?.buys ?? "").slice(0, 400).trim();
        const cap = Math.round(Number(body?.cap_usd ?? 0));
        const platform = String(body?.platform ?? "").slice(0, 40) || "other";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { send(400, { error: "bad_request", hint: "a valid email is required" }, cors); return; }
        if (buys.length < 4) { send(400, { error: "bad_request", hint: "say in one line what the agent should buy" }, cors); return; }
        if (!Number.isInteger(cap) || cap < 1 || cap > 5000) { send(400, { error: "bad_request", hint: "cap_usd: whole dollars per week, 1..5000" }, cors); return; }
        const perIp = launchCfg.perIpPerDay ?? 3, globalCap = launchCfg.globalPerDay ?? 50;
        const ip = clientIp(req);
        const day = new Date().toISOString().slice(0, 10);
        const list = loadLaunch();
        if (list.filter((r: any) => String(r.at).slice(0, 10) === day).length >= globalCap
          || list.filter((r: any) => r.ip === ip && String(r.at).slice(0, 10) === day).length >= perIp) {
          send(429, { error: "launch_limit_exceeded", limit: `${perIp} per IP per day`, contact: "founder@paydlux.com" }, cors);
          return;
        }
        list.push({ at: new Date().toISOString(), email, buys, cap_usd: cap, platform, ip });
        try {
          if (path.dirname(launchCfg.file)) mkdirSync(path.dirname(launchCfg.file), { recursive: true });
          writeFileSync(launchCfg.file, JSON.stringify(list));
        } catch { send(500, { error: "storage_failed" }, cors); return; }
        send(200, { ok: true, position: list.length, next: "The founder emails your vault address and phone-app link within one business day." }, cors);
        return;
      }
      // Door subscriptions ride this server: same TLS, same vault, same
      // primitives — one more product without a second service to babysit.
      if (door && (p === "/door" || p === "/door/status")) {
        let dbody: any = null;
        if (req.method === "POST") {
          let raw = "";
          for await (const c of req) { raw += c; if (raw.length > 16_000) break; }
          try { dbody = raw ? JSON.parse(raw) : null; } catch { dbody = null; }
        }
        // The buy page (paydlux.com/buy/) buys a door from the browser — same
        // pinned-origin CORS as /free and /waitlist.
        const doorSend = (code: number, body: any, extra?: Record<string, string>) =>
          send(code, body, { ...pageCors(req), ...(extra ?? {}) });
        await door(req, res, url, doorSend, dbody);
        return;
      }
      send(404, { error: "not_found", hint: "POST /check {url, vault?}; then GET /check?order=ID&tx=HASH" }); return;
    }

    sweepPending();
    let body: any = null;
    if (req.method === "POST") {
      let raw = "";
      for await (const c of req) { raw += c; if (raw.length > 16_000) break; }
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    }

    const tx = url.searchParams.get("tx");
    const asked = url.searchParams.get("order") ?? body?.order;
    const claim = url.searchParams.get("claim");
    const sameClaim = (a: string) => {
      const x = Buffer.from(a), y = Buffer.from(claim ?? "");
      return x.length === y.length && timingSafeEqual(x, y);
    };

    // paid delivery
    if (tx) {
      const order = asked ? book.get(asked) : undefined;
      if (!order) { send(400, { error: "unknown_order", hint: "POST /check {url} first, then pay, then retry with ?tx=" }); return; }
      const pend = pending.get(order.id);
      // Claim gate FIRST, before any status the ledger already knows: a bare
      // ?order&tx GET must not even answer 409, because 409 confirms which
      // on-chain payment belongs to which order.
      if (!pend || !sameClaim(pend.claim)) { send(403, { error: "claim_required", hint: "GET /check?order=..&tx=..&claim=.. — the claim came back in the POST /check 402 response and is not on the ledger" }); return; }
      if (order.redeemedTx) { send(409, { error: "order_already_paid", tx: order.redeemedTx }); return; }
      if (book.isSpent(tx)) { send(409, { error: "payment_already_used" }); return; }
      const v = await verifyIncomingPayment(tx, {
        payee: cfg.payee, amount: cfg.price, asset: { code: "XLM" },
        memo: order.memo, from: order.buyer, network: cfg.network,
      }, cfg.fetchJson);
      if (!v.ok) { send(202, { error: "not_paid_yet", reason: v.reason, order: order.id, memo: order.memo }); return; }

      book.markSpent(tx, order.id);
      funnel.delivered++;
      if (pend) pend.delivered = true;
      saveFunnel();
      logEvent({ e: "paid", order: order.id, ip: pend?.ip, ua: pend?.ua, host: pend ? hostOf(pend.url) : undefined });
      // The pending entry (and its claim) deliberately survives delivery so a
      // retry with the same claim gets a clean 409, not a confusing 403; the
      // hourly sweep removes it.
      const target = pend.url;
      const report = await probeEndpoint(target, { resolve: cfg.probeResolve, transport: cfg.probeTransport });
      const receipt = "chk_" + createHash("sha256").update(order.id + "|" + tx).digest("hex").slice(0, 12);
      send(200, {
        data: { checked: target, report },
        receipt,
        proof: { tx: v.tx, amount: v.amount, paidAt: v.paidAt, from: v.from, ledger: v.ledger,
          verify: `curl https://horizon${cfg.network === "public" ? "" : "-testnet"}.stellar.org/transactions/${v.tx}` },
      }, { "x-payment-response": JSON.stringify({ tx: v.tx, ledger: v.ledger }) });
      return;
    }

    // status poll — must not mint, and must not leak the payment link
    if (asked) {
      const order = book.get(asked);
      if (!order) { send(404, { error: "unknown_order", hint: "the order expired; ask for a new one" }); return; }
      const pend = pending.get(order.id);
      if (!pend || !sameClaim(pend.claim)) { send(403, { error: "claim_required" }); return; }
      if (order.redeemedTx) { logEvent({ e: "poll", order: asked, paid: true, ip: ipTag(clientIp(req)), ua: uaClass(String(req.headers["user-agent"] ?? "")) }); send(200, { paid: true, tx: order.redeemedTx, order: order.id }); return; }
      logEvent({ e: "poll", order: asked, paid: false, ip: ipTag(clientIp(req)), ua: uaClass(String(req.headers["user-agent"] ?? "")) });
      send(202, { paid: false, order: order.id, memo: order.memo, reason: "no payment seen for this order yet" });
      return;
    }

    // new request → 402 with a bound order
    if (req.method !== "POST" || typeof body?.url !== "string" || body.url.length > 2048) {
      send(400, { error: "bad_request", hint: "POST /check with {\"url\": \"https://…\", \"vault\": \"G…\"(optional)}" });
      return;
    }
    const order = book.issue(cfg.price, { code: "XLM" }, body.vault ? String(body.vault) : undefined);
    const claimSecret = randomBytes(12).toString("hex");
    const who = { ip: ipTag(clientIp(req)), ua: uaClass(String(req.headers["user-agent"] ?? "")), host: hostOf(body.url) };
    pending.set(order.id, { url: body.url, claim: claimSecret, createdAt: Date.now(), ...who });
    funnel.issued++; saveFunnel();
    logEvent({ e: "open", order: order.id, ...who });
    const t = terms(order, claimSecret);
    const v2 = x402Offer(order, "/check");
    send(402, { error: "payment_required", ...t, x402Version: 2, resource: v2.pr.resource, accepts: v2.pr.accepts },
      { "x-payment": JSON.stringify(t), "payment-required": v2.header });
  });

  return {
    server, book, pending, funnel,
    listen: (port: number) => new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r())),
  };
}
