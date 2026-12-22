// check-check.ts — the gate for check.paydlux.com. Stubs must prove they ran
// (sentinel) or did NOT run (refusals); one loop runs against the REAL testnet
// ledger with real signed XLM. Run: npx tsx stellar/check-check.ts
import { Keypair, Account, Asset, Memo, Operation, TransactionBuilder, Networks } from "@stellar/stellar-sdk";
import http from "node:http";
import fs from "node:fs";
import { startCheck, type CheckConfig } from "./check.js";
import type { Transport } from "./endpoint-probe.js";

let pass = 0, fail = 0;
const ok = (c: boolean, name: string, d = "") => { if (c) { pass++; console.log("  ok  " + name); } else { fail++; console.log("  FAIL " + name + (d ? " — " + d : "")); } };

const HOST = "check.paydlux.com";
const PAYEE = "GPAYEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEA";
const PRICE = "0.1";
const PORT = 4126;
// node:http lets us pin the Host header to the public hostname; undici fetch forbids it.
function api(path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }, host = HOST): Promise<{ status: number; json: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path, method: init?.method ?? "GET",
      headers: { host, "content-type": "application/json", ...(init?.headers ?? {}), ...(init?.body ? { "content-length": Buffer.byteLength(init.body) } : {}) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => { let j: any = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode ?? 0, json: j, headers: res.headers }); });
      });
    req.on("error", reject);
    if (init?.body) req.write(init.body);
    req.end();
  });
}

const PAYJSON = JSON.stringify({ scheme: "x402-stellar", network: "stellar:testnet", maxAmountRequired: "0.01", payTo: "GPROBEDEST000000000000000000000000000000000000000000000000", asset: { code: "USDC", issuer: "GISSUER000000000000000000000000000000000000000000000000000" } });

// ledger stub builder. The stub tx memo must match the CURRENT order's memo
// (verify compares want.memo), except in the memo-forgery scenario.
let currentMemo = "MATCH";
let currentAmount = "0.1"; // door orders pay other amounts — stub must follow the order
function ledgerStub(scenario: "ok" | "memo" | "under" | "fake-xlm" | "double" | "failed") {
  const calls: string[] = [];
  const tx: any = { successful: scenario !== "failed", memo_type: "text",
    memo: scenario === "memo" ? "ord_notthisone" : currentMemo, created_at: new Date().toISOString(), ledger: 123 };
  const pay = (over: Partial<any> = {}) => ({ type: "payment", to: PAYEE, from: "GBUYER", amount: currentAmount, asset_type: "native", ...over });
  const ops = scenario === "double" ? [pay(), pay()]
    : scenario === "under" ? [pay({ amount: "0.01" })]
    : scenario === "fake-xlm" ? [pay({ asset_type: "asset4", asset_code: "XLM", asset_issuer: "GFORGER" })]
    : [pay()];
  const fetchJson = async (url: string) => {
    calls.push(url);
    if (url.includes("/operations")) return { status: 200, body: { _embedded: { records: ops } } };
    if (url.includes("/transactions/notreal")) return { status: 404, body: null };
    if (url.includes("/transactions/")) return { status: 200, body: tx };
    return { status: 404, body: null };
  };
  return { fetchJson, calls };
}
const stubProbe = (status: number, headers: Record<string, string> = {}, text = "") => {
  const t: Transport & { calls: number } = Object.assign(async () => { t.calls++; return { status, headers, text }; }, { calls: 0 });
  return t;
};

async function order(srv: any, url = "https://probe-target.example/api"): Promise<{ order: string; memo: string; claim: string; hdr: string; prHdr: string }> {
  const r = await api("/check", { method: "POST", body: JSON.stringify({ url }) });
  const j: any = r.json;
  currentMemo = j.memo;
  return { order: j.order, memo: j.memo, claim: String(j.claim ?? ""), hdr: String(r.headers["x-payment"] ?? ""),
    prHdr: String(r.headers["payment-required"] ?? "") };
}

const main = async () => {
  // server bound for HTTP-surface tests (stub ledger, happy path by default)
  let scenario = "ok";
  const dyn = async (url: string) => ledgerStub(scenario as any).fetchJson(url);
  let probe402 = stubProbe(402, { "x-payment": PAYJSON });
  // free tier tuned small so the 429 gate is testable; the funnel file is a
  // scratch path — the suite must prove persistence survives a restart.
  const FUNNEL_FILE = process.env.TMPDIR ? process.env.TMPDIR + "paydlux-funnel-test.json" : "/tmp/paydlux-funnel-test.json";
  const DOOR_FILE = FUNNEL_FILE.replace("funnel", "door-subs");
  const LAUNCH_FILE = FUNNEL_FILE.replace(/[^/]+$/, "launch-test.json");
  const CLAIMS_FILE = FUNNEL_FILE.replace(/[^/]+$/, "check-claims-test.json");
  const UNLOCKS_FILE = FUNNEL_FILE.replace(/[^/]+$/, "free-unlocks-test.json");
  const mails: { to: string; subject: string; body: string }[] = [];
  try { fs.rmSync(FUNNEL_FILE, { force: true }); fs.rmSync(DOOR_FILE, { force: true }); fs.rmSync(FUNNEL_FILE.replace(/[^/]+$/, "waitlist.json"), { force: true }); fs.rmSync(LAUNCH_FILE, { force: true }); fs.rmSync(FUNNEL_FILE.replace(/[^/]+$/, "check-funnel-events.jsonl"), { force: true }); fs.rmSync(CLAIMS_FILE, { force: true }); fs.rmSync(UNLOCKS_FILE, { force: true }); } catch {}
  const srv = startCheck({ hostname: HOST, payee: PAYEE, network: "testnet", price: PRICE, fetchJson: dyn,
    probeResolve: async () => ["93.184.216.34"], // example.com's old public IP — keeps happy path off real DNS
    probeTransport: (o) => probe402(o), funnelFile: FUNNEL_FILE, freePerIpPerDay: 3, freeGlobalPerDay: 100,
    claim: { mail: async (to, subject, body) => { mails.push({ to, subject, body }); }, claimsFile: CLAIMS_FILE, unlocksFile: UNLOCKS_FILE },
    door: { payee: PAYEE, network: "testnet", launchPrice: "25", listPrice: "80", launchSlots: 2, subsFile: DOOR_FILE, fetchJson: dyn },
    launch: { file: LAUNCH_FILE, perIpPerDay: 2, globalPerDay: 50 } });
  await srv.listen(PORT);

  console.log("http surface:");
  { const r = await api("/check", {}, "evil.example"); ok(r.status === 403, "wrong Host → 403"); }
  { const r = await api("/check", { method: "POST", body: "{}" }); ok(r.status === 400, "POST without url → 400"); }
  { const r = await api("/terms"); const j: any = r.json; ok(j.maxAmountRequired === PRICE && j.payTo === PAYEE, "/terms publishes price and payee"); }
  { const r = await api("/"); ok(r.status === 402 && /payment_required/.test(String(r.json?.error)) && String(r.json?.price).includes(PRICE), "GET / -> 402 self-describing (a metered front door speaks 402)"); }
  {
    // x402-conformance P2-P4: the 402 must carry a decodable V2 PaymentRequired
    // in PAYMENT-REQUIRED (base64 JSON) with complete accepts entries. Pinned
    // because the live suite graded P2-fail on 2026-12-14 and 191 opened
    // orders died unpaid at the spec client's parse step.
    const r = await api("/");
    const pr = JSON.parse(Buffer.from(String(r.headers["payment-required"] ?? ""), "base64").toString());
    const a = pr?.accepts?.[0];
    ok(pr?.x402Version === 2 && pr?.resource?.url === "https://" + HOST + "/" && Array.isArray(pr?.accepts) && pr.accepts.length === 1
      && a?.scheme === "exact" && a?.network === "stellar:testnet" && a?.amount === "1000000"
      && a?.asset === "native" && a?.payTo === PAYEE && a?.maxTimeoutSeconds === 3600,
      "GET / 402 carries decodable V2 Payment-Required (0.1 XLM = 1000000 stroops, CAIP-2 stellar:testnet)");
    ok(JSON.stringify(r.json?.accepts) === JSON.stringify(pr.accepts), "GET / 402 body and header carry the SAME offer (no drift)");
  }
  {
    // P10: /.well-known/x402 must be a JSON object listing the tested URL, with
    // declared terms EQUAL to a live 402 offer (case-insensitive) and the amount
    // as a string of base units. Built from the same offer object, so equality
    // is a drift canary, not a hope.
    const m = await api("/.well-known/x402");
    const j: any = m.json;
    const live: any = JSON.parse(Buffer.from(String((await api("/")).headers["payment-required"] ?? ""), "base64").toString());
    const la = live.accepts[0], ma = j?.resources?.[0]?.accepts?.[0];
    const eq = (a: string, b: string) => String(a).toLowerCase() === String(b).toLowerCase();
    ok(m.status === 200 && j?.x402Version === 2 && j?.repository === "github.com/Mesher589/paydlux"
      && j?.resources?.[0]?.url === "https://" + HOST
      && eq(ma?.scheme, la?.scheme) && eq(ma?.network, la?.network) && eq(ma?.asset, la?.asset)
      && eq(ma?.payTo, la?.payTo) && ma?.amount === la?.amount && /^\d+$/.test(String(ma?.amount)),
      "/.well-known/x402 manifest lists the tested URL with terms equal to the live 402 (P10)");
  }
  {
    // simulate the tunnel forwarding plain HTTP: Cloudflare sets x-forwarded-proto
    const fwd: any = await new Promise((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port: PORT, path: "/terms", headers: { host: HOST, "x-forwarded-proto": "http" } }, (rs) => {
        rs.resume(); resolve({ status: rs.statusCode, loc: rs.headers.location });
      });
      rq.on("error", reject); rq.end();
    });
    ok(fwd.status === 301 && String(fwd.loc).startsWith("https://" + HOST), "x-forwarded-proto: http → 301 to https");
  }

  console.log("402 issuance and polling:");
  {
    const o1 = await order(srv);
    const sizeBefore = srv.book.size;
    const poll: any = (await api(`/check?order=${o1.order}&claim=${o1.claim}`)).json;
    ok((poll as any).paid === false && (poll as any).order === o1.order && srv.book.size === sizeBefore, "poll reuses order, mints nothing");
    ok(o1.hdr.includes("maxAmountRequired") && o1.memo.startsWith("ord_"), "402 carries x-payment header + unguessable memo");
    ok(/^[0-9a-f]{24}$/.test(o1.claim) && o1.hdr.includes(o1.claim), "402 issues a 128-bit claim secret (in body + x-payment)");
    {
      // The issued-order 402 must carry the same V2 offer, bound to THIS order.
      const pr = JSON.parse(Buffer.from(o1.prHdr, "base64").toString());
      ok(pr?.x402Version === 2 && pr?.resource?.url === "https://" + HOST + "/check"
        && pr?.accepts?.[0]?.amount === "1000000" && pr?.accepts?.[0]?.extra?.memo === o1.memo
        && pr?.accepts?.[0]?.extra?.order === o1.order && pr?.accepts?.[0]?.extra?.paymentFlow === "upfront"
        && !JSON.stringify(pr).includes(o1.claim),
        "issued 402 V2 offer binds this order's memo+id, upfront flow — and never leaks the claim");
    }
    const bad: any = (await api(`/check?order=${o1.order}&tx=notreal&claim=${o1.claim}`)).json;
    ok((bad as any).error === "not_paid_yet" && (bad as any).reason.includes("not a transaction hash"), "junk tx → 202 not_paid_yet");
    {
      // The walk-away ledger: every funnel move is one line, hashed ip + class only.
      const evFile = FUNNEL_FILE.replace(/[^/]+$/, "check-funnel-events.jsonl");
      const lines = fs.existsSync(evFile) ? fs.readFileSync(evFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
      const open = lines.find((l: any) => l.e === "open" && l.order === o1.order);
      const pollEv = lines.find((l: any) => l.e === "poll" && l.order === o1.order);
      ok(!!open && typeof open.ip === "string" && /^[0-9a-f]{10}$/.test(open.ip) && ["browser", "agent", "other"].includes(open.ua), "funnel event log records the open with hashed ip + visitor class (never a raw address)");
      ok(!!pollEv && pollEv.paid === false, "funnel event log records the unpaid poll (this is the walk-away line)");
    }
    const unk = await api(`/check?order=ord_nope&tx=${"ab".repeat(32)}`);
    ok(unk.status === 400, "unknown order + tx → 400");
    // The on-chain race: a watcher who read memo=ord_… off a stranger's
    // payment knows order+tx but NOT the claim — every door must answer 403.
    const race = await api(`/check?order=${o1.order}&tx=${"ab".repeat(32)}`);
    ok(race.status === 403 && race.json?.error === "claim_required", "order+tx without claim (the on-chain race) → 403, no status leak");
    const race2 = await api(`/check?order=${o1.order}&tx=${"ab".repeat(32)}&claim=deadbeefdeadbeefdeadbeef`);
    ok(race2.status === 403, "wrong claim → same 403, indistinguishable");
    const race3 = await api(`/check?order=${o1.order}`);
    ok(race3.status === 403, "status poll without claim → 403");
  }

  console.log("ledger verification (stub must be consulted):");
  const forgeries: Array<[any, string, string]> = [
    ["memo", "wrong memo → refused", "does not name this order"],
    ["under", "underpaid → refused", "underpaid"],
    ["fake-xlm", "token named XLM → refused", "not native XLM"],
    ["double", "double payment op → refused", "more than once"],
    ["failed", "failed tx → refused", "failed on the ledger"],
  ];
  for (const [sc, name, frag] of forgeries) {
    scenario = sc;
    const o = await order(srv);
    const v: any = (await api(`/check?order=${o.order}&tx=${"ab".repeat(32)}&claim=${o.claim}`, undefined)).json;
    ok((v as any).error === "not_paid_yet" && String((v as any).reason).includes(frag), name, JSON.stringify(v).slice(0, 120));
  }
  scenario = "ok";

  console.log("happy path (delivery only on verified payment):");
  let paidOnce = "";
  {
    probe402 = stubProbe(402, { "x-payment": PAYJSON });
    const o = await order(srv);
    const r = await api(`/check?order=${o.order}&tx=${"ab".repeat(32)}&claim=${o.claim}`);
    const j: any = r.json;
    paidOnce = "ab".repeat(32);
    ok(r.status === 200 && j.data?.report?.verdict === "PAYABLE" && probe402.calls === 1, "verified payment → 200 PAYABLE report, probe ran exactly once");
    ok(String(j.receipt).startsWith("chk_") && j.proof?.tx === paidOnce, "receipt + proof attached");
    ok(String(r.headers["x-payment-response"]).includes("ledger"), "x-payment-response header set");
    const again = await api(`/check?order=${o.order}&tx=${paidOnce}&claim=${o.claim}`);
    ok(again.status === 409, "same order + same tx again → 409 order_already_paid");
    const o2 = await order(srv);
    const reuse = await api(`/check?order=${o2.order}&tx=${paidOnce}&claim=${o2.claim}`);
    ok(reuse.status === 409, "same tx on a different order → 409 payment_already_used");
    const poll2: any = (await api(`/check?order=${o.order}&claim=${o.claim}`)).json;
    ok((poll2 as any).paid === true, "poll after payment reports paid:true");
  }

  console.log("paid probe honesty:");
  {
    const o = await order(srv, "http://127.0.0.1:9999/internal");
    const r = await api(`/check?order=${o.order}&tx=${"cd".repeat(32)}&claim=${o.claim}`); // fresh tx — the happy-path hash is spent
    const j: any = r.json;
    ok(r.status === 200 && j.data.report.verdict === "REFUSED" && j.data.report.security.privateTargetRefused === true,
      "private target → report says REFUSED, never probed");
  }

  console.log("free tier + funnel counters:");
  {
    const FREE = (ip: string) => api("/free", { method: "POST", body: JSON.stringify({ url: "https://probe-target.example/api" }), headers: { "x-forwarded-for": ip } });
    const g = await api("/free", {}, HOST);
    ok(g.status === 400, "GET /free → 400 (POST only)");
    const bad = await api("/free", { method: "POST", body: "{}", headers: { "x-forwarded-for": "8.8.8.1", origin: "https://paydlux.com" } });
    ok(bad.status === 400, "POST /free without url → 400");
    ok(bad.headers["access-control-allow-origin"] === "https://paydlux.com", "/free answers are readable by the paydlux.com page (web form CORS)");
    const before = await api("/stats");
    ok(before.status === 200 && before.json?.paid?.orders_opened >= 1, "/stats answers aggregate counters");

    probe402 = stubProbe(402, { "x-payment": PAYJSON });
    const f1 = await FREE("8.8.8.2");
    ok(f1.status === 200 && f1.json?.data?.report?.verdict === "PAYABLE" && f1.json?.data?.tier === "free-quick",
      "free POST → quick PAYABLE verdict");
    ok(!f1.json?.proof && !f1.json?.receipt, "free verdict carries NO proof/receipt — that is the paid product");
    ok(probe402.calls === 1, "free tier runs the probe exactly once");
    await FREE("8.8.8.2"); await FREE("8.8.8.2");
    const over = await FREE("8.8.8.2");
    ok(over.status === 429 && over.json?.error === "free_limit_exceeded", "4th free call from same IP → 429");
    const other = await FREE("8.8.8.3");
    ok(other.status === 200, "different IP unaffected by that IP's cap");

    // stats must move exactly as this block behaved
    const after = await api("/stats");
    ok((after.json as any).free_reports_delivered === (before.json as any).free_reports_delivered + 4,
      "stats: free delivered counts 4 verdicts (blocked one excluded)");
    ok((after.json as any).free_refused_limit === (before.json as any).free_refused_limit + 1, "stats: 429 counted");
    const issuedBefore = (before.json as any).paid.orders_opened, delivBefore = (before.json as any).paid.reports_delivered;
    await order(srv);
    const after2 = await api("/stats");
    ok((after2.json as any).paid.orders_opened === issuedBefore + 1 && (after2.json as any).paid.reports_delivered === delivBefore,
      "stats: issuing an order moves orders_opened, not reports_delivered");

    // persistence: what is in RAM must be what is on disk (restart-proof counters)
    const onDisk = JSON.parse(fs.readFileSync(FUNNEL_FILE, "utf8"));
    ok(onDisk.issued === srv.funnel.issued && onDisk.free === srv.funnel.free && onDisk.delivered === srv.funnel.delivered,
      "funnel file on disk matches live counters (survives restart)");
    const r = await api("/");
    ok(String(r.json?.free).includes("/free"), "GET / 402 advertises the free path");
  }

  console.log("email gate (free cap → verified-email unlock):");
  {
    const FREE = (ip: string) => api("/free", { method: "POST", body: JSON.stringify({ url: "https://probe-target.example/api" }), headers: { "x-forwarded-for": ip } });
    const CLAIM = (email: string, ip: string) => api("/claim", { method: "POST", body: JSON.stringify({ email }), headers: { "x-forwarded-for": ip, origin: "https://paydlux.com" } });
    probe402 = stubProbe(402, { "x-payment": PAYJSON });
    { const g = await api("/claim", {}, HOST); ok(g.status === 400, "GET /claim → 400 (POST only)"); }
    { const b = await CLAIM("nope", "198.51.100.1"); ok(b.status === 400, "POST /claim with bad email → 400"); }
    await FREE("198.51.100.2"); await FREE("198.51.100.2"); await FREE("198.51.100.2");
    const blocked = await FREE("198.51.100.2");
    ok(blocked.status === 429 && String(blocked.json?.claim).includes("/claim"), "429 at the cap advertises POST /claim as the way back");
    const sent0 = mails.length;
    const c1 = await CLAIM("Unlocker@Example.com ", "198.51.100.2");
    ok(c1.status === 200 && mails.length === sent0 + 1, "valid claim → 200 and exactly one mail");
    ok(mails[sent0].to === "unlocker@example.com", "claim normalizes the email before storing/mailing");
    const mlink = String(mails[sent0].body).match(/token=([0-9a-f]{32})/);
    ok(!!mlink, "the mail carries a 128-bit token link");
    ok(c1.headers["access-control-allow-origin"] === "https://paydlux.com", "/claim answers are readable by the paydlux.com page (CORS)");
    const dup = await CLAIM("unlocker@example.com", "198.51.100.2");
    ok(dup.status === 200 && mails.length === sent0 + 1, "duplicate claim within 15 min → 200, no second mail");
    const wrong = await api("/claim/verify?token=" + "0".repeat(32), { headers: { "x-forwarded-for": "198.51.100.2" } });
    ok(wrong.status === 404, "unknown token → 404 page");
    const v = await api("/claim/verify?token=" + mlink![1], { headers: { "x-forwarded-for": "198.51.100.5" } });
    ok(v.status === 200, "the one click verifies the email and unlocks the clicking device");
    const fourth = await FREE("198.51.100.2");
    ok(fourth.status === 200, "the device that ASKED (different IP than the clicker) is unlocked too — cellular click vs Wi-Fi use");
    const clickDevice = await FREE("198.51.100.5");
    ok(clickDevice.status === 200, "the clicking device gets checks on its own quota as well");
    const v2 = await api("/claim/verify?token=" + mlink![1], { headers: { "x-forwarded-for": "198.51.100.2" } });
    ok(v2.status === 410, "link is single-use → second click 410");
    await FREE("198.51.100.2"); await FREE("198.51.100.2"); await FREE("198.51.100.2"); await FREE("198.51.100.2");
    const over8 = await FREE("198.51.100.2");
    ok(over8.status === 429 && String(over8.json?.limit).includes("8"), "unlock lifts the cap 3 → 8, and no further");
    const freshIp = await FREE("198.51.100.9");
    ok(freshIp.status === 200 && freshIp.json?.data, "another device is on its own quota — unlocks are device-bound");
    ok(await CLAIM("two@example.com", "198.51.100.2").then((x) => x.status === 200) && await CLAIM("three@example.com", "198.51.100.2").then((x) => x.status === 200), "per-IP claim budget allows the honest three");
    const c4 = await CLAIM("four@example.com", "198.51.100.2");
    ok(c4.status === 429 && c4.json?.error === "claim_limit_exceeded", "4th claim link from one IP in a day → 429 (list-building bounded too)");
    const st = await api("/stats");
    const cl: any = (st.json as any).claims;
    ok(cl && cl.links_sent >= 3 && cl.verified >= 1 && cl.active_unlocks >= 1, "/stats publishes claim aggregates");
    ok(!JSON.stringify(st.json).includes("unlocker@") && !JSON.stringify(st.json).includes("example.com"), "/stats leaks no emails");
    const onDisk = JSON.parse(fs.readFileSync(CLAIMS_FILE, "utf8"));
    ok(Array.isArray(onDisk) && onDisk.some((x: any) => x.status === "verified"), "claims persist to disk (restart-proof)");
    const evts = fs.readFileSync(FUNNEL_FILE.replace(/[^/]+$/, "check-funnel-events.jsonl"), "utf8");
    ok(/"e":"claim_sent"/.test(evts) && /"e":"claim_verified"/.test(evts), "funnel event log sees claim_sent and claim_verified");
    ok(!evts.includes("unlocker@") && evts.includes("198.51.100.2") === false, "events carry hashed emails and hashed IPs, never raw");
  }

  console.log("door subscriptions (launch slots enforced by the order, not the page):");
  {
    const DOOR = (email: string, txq = "") => api(`/door${txq}`, txq ? undefined : { method: "POST", body: JSON.stringify({ url: "https://customer.example/api", email }) });
    const badReq = await api("/door", { method: "POST", body: "{}" });
    ok(badReq.status === 400, "POST /door without url/email → 400");
    const noMail = await api("/door", { method: "POST", body: JSON.stringify({ url: "https://x.example", email: "nope" }) });
    ok(noMail.status === 400, "invalid email → 400");
    const s0 = await api("/door/status?email=nobody@example.com");
    ok(s0.status === 404 && s0.json?.error === "no_subscription", "status for unknown email → 404 no_subscription");

    const payDoor = async (email: string, txHash: string) => {
      const r = await DOOR(email);
      const j: any = r.json;
      currentMemo = j.memo; currentAmount = j.maxAmountRequired;
      const g = await api(`/door?order=${j.order}&tx=${txHash}&claim=${j.claim}`);
      return { order: j, price: j.maxAmountRequired, got: g, body: g.json };
    };
    const d1 = await payDoor("a@customer.example", "a1".repeat(32));
    ok(d1.price === "25" && d1.body?.data?.subscription?.active === true && d1.body?.proof?.tx, "paid door order → active subscription at launch price 25 + proof");
    const st = await api("/door/status?email=a@customer.example");
    ok(st.json?.active === true && st.json?.days_left >= 29, "status: paid up ~30 days ahead");
    const race = await api(`/door?order=${d1.order.order}&tx=${"a1".repeat(32)}`);
    ok(race.status === 403, "door delivery without the claim secret → 403 (ledger-race defence shared with /check)");
    const d2 = await payDoor("b@customer.example", "b2".repeat(32));
    ok(d2.price === "25", "launch slot 2 still launch price");
    const d3o = await DOOR("c@customer.example");
    ok(d3o.status === 402 && d3o.json?.maxAmountRequired === "80", "slot 3: the ISSUED ORDER itself carries list price 80 — scarcity is in the terms, not a banner");
    const renew = await payDoor("a@customer.example", "c3".repeat(32));
    const st2 = await api("/door/status?email=a@customer.example");
    ok(renew.body?.data?.subscription?.paid_through > st.json.paid_through && st2.json?.days_left >= 59,
      "renewal extends the SAME subscription from paid_through, not from today");
    ok(fs.existsSync(DOOR_FILE) && JSON.parse(fs.readFileSync(DOOR_FILE, "utf8")).length === 2, "two subscriptions persisted to disk");
    const statsDoor: any = (await api("/stats")).json;
    ok(statsDoor?.subscriptions?.active_subscriptions === 2 && statsDoor.subscriptions.launch_slots === 2, "/stats now also shows the subscription line");
    // CORS: paydlux.com pages render live counters from /stats (origin-locked, like /free)
    const corsOk = await api("/stats", { headers: { origin: "https://paydlux.com" } });
    ok(corsOk.status === 200 && corsOk.headers["access-control-allow-origin"] === "https://paydlux.com", "/stats sends CORS to paydlux.com");
    const corsEvil = await api("/stats", { headers: { origin: "https://evil.example" } });
    ok(corsEvil.status === 200 && corsEvil.headers["access-control-allow-origin"] === undefined, "/stats sends NO CORS to a foreign origin");
    currentAmount = PRICE;

    // waitlist capture (the /fixes/ demand test) — file lives next to FUNNEL_FILE
    const wl1 = await api("/waitlist", { method: "POST", body: JSON.stringify({ email: "Dev@Example.com ", topic: "fixes" }) });
    ok(wl1.status === 200 && wl1.json?.ok === true && wl1.json.count === 1, "waitlist signup accepted, email normalized");
    const wl2 = await api("/waitlist", { method: "POST", body: JSON.stringify({ email: "dev@example.com", topic: "fixes" }) });
    ok(wl2.json?.note === "already on this list" && wl2.json.count === 1, "duplicate signup does not double-count");
    const wl3 = await api("/waitlist", { method: "POST", body: JSON.stringify({ email: "nope", topic: "fixes" }) });
    ok(wl3.status === 400, "waitlist refuses a malformed email");
    const statsWl: any = (await api("/stats")).json;
    ok(statsWl?.waitlist_signups === 1, "/stats shows the waitlist count");
    const wlRaw = await api("/waitlist", { method: "POST", body: "{}", headers: { origin: "https://paydlux.com" } });
    ok(wlRaw.headers["access-control-allow-origin"] === "https://paydlux.com", "waitlist responses carry the page-origin CORS header");

    // flagship intake (the /setup/ form queue): validated, capped, persisted
    const la1 = await api("/launch", { method: "POST", body: JSON.stringify({ email: " Founder@Paydlux.com ", buys: " weather data from api.example.com ", cap_usd: 20, platform: "Claude" }), headers: { origin: "https://www.paydlux.com" } });
    ok(la1.status === 200 && la1.json?.ok === true && la1.json.position === 1, "launch request accepted, queue position reported");
    ok(la1.headers["access-control-allow-origin"] === "https://www.paydlux.com", "launch responses echo the page-origin CORS header (bare and www both work)");
    const laFile1 = JSON.parse(fs.readFileSync(LAUNCH_FILE, "utf8"));
    ok(laFile1[0]?.email === "founder@paydlux.com" && laFile1[0]?.buys === "weather data from api.example.com" && laFile1[0]?.cap_usd === 20, "launch record persisted with normalized fields");
    const la2 = await api("/launch", { method: "POST", body: JSON.stringify({ email: "two@example.com", buys: "price feeds for market research", cap_usd: 5 }) });
    ok(la2.status === 200 && la2.json?.position === 2, "second launch request increments the queue");
    const laBad = await api("/launch", { method: "POST", body: JSON.stringify({ email: "nope", buys: "anything at all", cap_usd: 20 }) });
    ok(laBad.status === 400, "launch refuses a malformed email");
    const laCap = await api("/launch", { method: "POST", body: JSON.stringify({ email: "ok@example.com", buys: "weather data here", cap_usd: 99999 }) });
    ok(laCap.status === 400 && /cap/.test(String(laCap.json?.hint)), "launch refuses an out-of-range weekly cap");
    const laShort = await api("/launch", { method: "POST", body: JSON.stringify({ email: "ok@example.com", buys: "x", cap_usd: 10 }) });
    ok(laShort.status === 400, "launch refuses an empty buys line");
    const la429 = await api("/launch", { method: "POST", body: JSON.stringify({ email: "three@example.com", buys: "a valid request here", cap_usd: 9 }) });
    ok(la429.status === 429 && la429.json?.error === "launch_limit_exceeded", "launch per-IP/day cap enforced");
    const statsLa: any = (await api("/stats")).json;
    ok(statsLa?.launch?.today === 2 && statsLa?.launch?.total === 2, "/stats shows the launch queue count");

    // ---- USD-pegged door: the order carries $5 worth of XLM at the rate we saw ----
    const apiPeg = (port: number, init: { path: string; method?: string; body?: string; origin?: string }) => new Promise<any>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: init.path, method: init.method ?? "GET",
        headers: { host: HOST, "content-type": "application/json", ...(init.origin ? { origin: init.origin } : {}), ...(init.body ? { "content-length": Buffer.byteLength(init.body) } : {}) } }, (res) => {
        let raw = ""; res.on("data", (c) => (raw += c));
        res.on("end", () => { let j: any = null; try { j = JSON.parse(raw); } catch {} resolve({ status: res.statusCode ?? 0, json: j, headers: res.headers }); });
      });
      req.on("error", reject); if (init.body) req.write(init.body); req.end();
    });
    let rateCalls = 0;
    const DOOR_PEG = FUNNEL_FILE.replace(/[^/]+$/, "door-peg.json");
    try { fs.rmSync(DOOR_PEG, { force: true }); } catch {}
    const srvPeg: any = startCheck({ hostname: HOST, payee: PAYEE, network: "testnet", price: PRICE, fetchJson: dyn,
      door: { payee: PAYEE, network: "testnet", launchUsd: 5, listUsd: 10, launchSlots: 2, subsFile: DOOR_PEG,
              fetchJson: dyn, fetchUsdRate: async () => { rateCalls++; return 0.5; } } });
    await srvPeg.listen(PORT + 1);
    const peg1 = await apiPeg(PORT + 1, { path: "/door", method: "POST", body: JSON.stringify({ url: "https://api.test/x", email: "peg@paydlux.com" }) });
    ok(peg1.status === 402 && Number(peg1.json.maxAmountRequired) === 10, "pegged door: $5 launch at 0.5 USD/XLM prices the order at 10 XLM");
    ok(String(peg1.json.price_now).includes("US$5 at 0.5"), "the 402 says which USD target and rate priced it");
    ok(peg1.json.launch.launch_usd === 5 && peg1.json.launch.list_usd === 10 && peg1.json.launch.usd_per_xlm === 0.5, "launch block speaks USD now");
    const pegWww = await apiPeg(PORT + 1, { path: "/door", method: "POST", origin: "https://www.paydlux.com", body: JSON.stringify({ url: "https://api.test/z", email: "peg@paydlux.com" }) });
    ok(pegWww.status === 402 && pegWww.headers["access-control-allow-origin"] === "https://www.paydlux.com", "www page origin is echoed — checkout works on www.paydlux.com too");
    const pegEvil = await apiPeg(PORT + 1, { path: "/door", method: "POST", origin: "https://evil.example", body: JSON.stringify({ url: "https://api.test/z", email: "x@evil.example" }) });
    ok(pegEvil.status === 402 && !pegEvil.headers["access-control-allow-origin"], "foreign origins get no CORS — they can open an order but never read it");
    const peg2 = await apiPeg(PORT + 1, { path: "/door", method: "POST", body: JSON.stringify({ url: "https://api.test/y", email: "peg2@paydlux.com" }) });
    ok(rateCalls === 1, "rate feed cached across orders (one fetch for two orders)");
    const pegStats = await apiPeg(PORT + 1, { path: "/stats" });
    ok(pegStats.json?.subscriptions?.launch_usd === 5 && pegStats.json.subscriptions.usd_per_xlm === 0.5, "/stats peg line: sticker in USD + last rate");
    srvPeg.server.close();
    const srvDown: any = startCheck({ hostname: HOST, payee: PAYEE, network: "testnet", price: PRICE,
      door: { payee: PAYEE, network: "testnet", launchUsd: 5, listUsd: 10, launchSlots: 2, fetchJson: dyn, fetchUsdRate: async () => null } });
    await srvDown.listen(PORT + 2);
    const pegDown = await apiPeg(PORT + 2, { path: "/door", method: "POST", body: JSON.stringify({ url: "https://api.test/x", email: "down@paydlux.com" }) });
    ok(pegDown.status === 503 && pegDown.json?.error === "price_feed_unavailable", "no rate, no order: we never price blind");
    srvDown.server.close();
  }

  console.log("LIVE loop against the real testnet ledger:");
  {
    const buyer = Keypair.random(), payeeAcct = Keypair.random();
    for (const [kp, name] of [[buyer, "buyer"], [payeeAcct, "payee"]] as const) {
      const fr = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(kp.publicKey())}`);
      if (!fr.ok) throw new Error(`friendbot ${name} ${fr.status}`);
    }
    // second server: real Horizon reads, stubbed probe transport
    const srv2 = startCheck({ hostname: HOST, payee: payeeAcct.publicKey(), network: "testnet", price: PRICE, probeTransport: stubProbe(402, { "x-payment": PAYJSON }) });
    const srv2res = srv2 as any; srv2res.server.close(); // replace port: use same port after closing srv1? no — run srv2 on PORT via one listen
    // NOTE: srv1 still holds PORT; close srv1 first
    await new Promise<void>((r) => srv.server.close(() => r()));
    await srv2.listen(PORT);

    const o = await order(srv2, "https://example.com/feed");
    const horizon = "https://horizon-testnet.stellar.org";
    const src: any = await (await fetch(`${horizon}/accounts/${buyer.publicKey()}`)).json();
    const tx = new TransactionBuilder(new Account(buyer.publicKey(), src.sequence), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: payeeAcct.publicKey(), asset: Asset.native(), amount: PRICE }))
      .addMemo(Memo.text(o.memo)).setTimeout(120).build();
    tx.sign(buyer);
    const sub = await (await fetch(`${horizon}/transactions`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "tx=" + encodeURIComponent(tx.toXDR()) })).json();
    if (!sub.hash) throw new Error("testnet refused payment: " + JSON.stringify(sub.extras ?? sub));
    let j: any = null;
    for (let i = 0; i < 12 && !j?.data; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      j = (await api(`/check?order=${o.order}&tx=${sub.hash}&claim=${o.claim}`)).json;
    }
    ok(j?.data?.report?.verdict === "PAYABLE" && j?.proof?.tx === sub.hash, "real XLM with the right memo → 200 PAYABLE report", JSON.stringify(j).slice(0, 160));
    const o3 = await order(srv2);
    const raceLive: any = (await api(`/check?order=${o3.order}&tx=${sub.hash}`)).json;
    ok((raceLive as any).error === "claim_required" || (raceLive as any).error === "unknown_order", "live: spent-tx race on another order leaks nothing");
    const reuse2: any = (await api(`/check?order=${o3.order}&tx=${sub.hash}&claim=${o3.claim}`)).json;
    ok((reuse2 as any).error === "payment_already_used", "live: that real payment can never buy a second report");
    srv2res.server.close();
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  if (fail) process.exit(1);
};
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
