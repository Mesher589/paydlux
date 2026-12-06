#!/usr/bin/env npx tsx
// Adversarial tests for the buyer-side network guard (PDX-02, Dec 2026 audit:
// "the MCP buying and payment-status paths do not use the probe component, so
// it does not close the SSRF finding").
//
// This drives guardedFetch the way a hostile seller would: URLs pointing at
// localhost, private ranges, link-local metadata addresses, and hosts whose DNS
// answers resolve privately. Every one must be refused BEFORE any connection
// is attempted — an injected transport that records calls proves it. Also
// proves the guard still works for real traffic: a local server is reachable
// with the explicit allowPrivate opt-in, custom headers arrive, POST bodies
// arrive, and a 302 is returned as an answer, never chased.
//
// Run:  npx tsx stellar/net-guard-check.ts
import { createServer } from "node:http";
import { guardedFetch } from "./net-guard.ts";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : ` — ${detail}`}`);
  if (!cond) fails++;
};

const attempts: string[] = [];
const fakeTransport = async (o: any) => { attempts.push(`${o.method} ${o.host}:${o.port}${o.path}`); return { status: 200, headers: {}, text: "pong" }; };
const resolve = (ips: string[]) => async () => ips;

const main = async () => {
  console.log("\nbuyer-side SSRF guard\n");

  // ---------------------------------------------------------------- refusals
  for (const [url, why] of [
    ["http://127.0.0.1:9/", "loopback v4"],
    ["http://localhost:8080/admin", "localhost by name"],
    ["http://169.254.169.254/latest/meta-data/", "cloud metadata (link-local)"],
    ["http://10.1.2.3/secret", "10/8 private"],
    ["http://192.168.0.1/", "192.168/16 private"],
    ["http://172.16.5.5/", "172.16/12 private"],
    ["http://[::1]/", "loopback v6"],
    ["http://metadata.google.internal/", "metadata hostname resolving private"],
  ] as const) {
    attempts.length = 0;
    let reason = "";
    try {
      await guardedFetch(url, {}, { resolve: resolve(["169.254.169.254"]), transport: fakeTransport });
    } catch (e) { reason = (e as Error).message; }
    ok(`refuses ${why} (${url})`, /private\/internal|refusing/.test(reason) && attempts.length === 0, `reason: ${reason || "ALLOWED — connected!"}`);
  }

  // Literal private IPv6 in an IPv6 bracket URL must be caught with no DNS at all.
  {
    let reason = "";
    try { await guardedFetch("http://[fd00::1]/", {}, { transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok("refuses unique-local IPv6 literal", /private\/internal/.test(reason), reason);
  }

  // A hostname whose A records are mixed (one public, one private) is refused
  // outright — a public first answer is exactly how DNS round-robin attacks ride.
  {
    attempts.length = 0;
    let reason = "";
    try {
      await guardedFetch("https://evil.example/api", {}, { resolve: async () => ["93.184.216.34", "10.0.0.1"], transport: fakeTransport });
    } catch (e) { reason = (e as Error).message; }
    ok("refuses a host with ANY private address in its DNS answers", /private\/internal/.test(reason), reason);
  }

  // Scheme wall: file:, gopher:, data: never reach a transport.
  for (const url of ["file:///etc/passwd", "gopher://127.0.0.1:6667/", "data:text/plain,x"]) {
    attempts.length = 0;
    let reason = "";
    try { await guardedFetch(url, {}, { resolve: resolve(["93.184.216.34"]), transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok(`refuses non-http scheme (${url.split(":")[0]}:)`, /only http\(s\)|valid URL/.test(reason) && attempts.length === 0, reason);
  }

  // DNS rebinding at the connection layer: the transport is told to connect to
  // the pinned, validated address — not to re-resolve the hostname.
  {
    attempts.length = 0;
    let pinned = "";
    await guardedFetch("https://seller.example/api", {}, {
      resolve: resolve(["93.184.216.34"]),
      transport: async (o: any) => { pinned = String((o.headers as any)["x-paydl-pin-ip"]); return { status: 200, headers: {}, text: "ok" }; },
    });
    ok("connects to the PINNED address, not a re-resolution", pinned === "93.184.216.34", `pin was ${pinned || "(absent)"}`);
  }

  // ---------------------------------------------------------------- works
  // Real server on loopback, reached ONLY through the explicit opt-in — this
  // is the local-dev door (gateway on 127.0.0.1), and it is opt-in, not default.
  const hits: string[] = [];
  const srv = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === "/moved") { res.writeHead(302, { location: "http://127.0.0.1:1/admin" }); res.end(); return; }
    let body = "";
    req.on("data", (c) => body += c);
    req.on("end", () => {
      res.writeHead(402, { "x-payment": JSON.stringify({ maxAmountRequired: "1.5", vault: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ23" }) });
      res.end(JSON.stringify({ order: "ord_9", body: body || null, payHeader: String(req.headers["x-payment"] ?? "") }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  {
    let reason = "";
    try { await guardedFetch(base + "/api", {}, {}); } catch (e) { reason = (e as Error).message; }
    ok("loopback is REFUSED unless the caller opts in", /private\/internal/.test(reason), reason || "connected anyway");
    const r = await guardedFetch(base + "/api", { method: "POST", body: "hello", headers: { "x-payment": "{\"intent\":1}" } }, { allowPrivate: true });
    const j: any = await r.json();
    ok("with allowPrivate, POST + custom headers arrive", r.status === 402 && j.body === "hello" && j.payHeader.includes("intent"), JSON.stringify(j));
    const pay = r.headers.get("X-Payment");
    ok("response headers are readable the fetch way", !!pay && pay.includes("maxAmountRequired"), String(pay));
    const moved = await guardedFetch(base + "/moved", {}, { allowPrivate: true });
    ok("a 302 is an ANSWER, never chased", moved.status === 302 && hits.length === 2, `status ${moved.status}, server hits ${hits.length}`);
  }
  srv.close();

  console.log(fails ? `\n${fails} FAILURES` : "\nall good");
  process.exit(fails ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
