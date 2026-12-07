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
    ["https://127.0.0.1:9/", "loopback v4"],
    ["https://localhost:8080/admin", "localhost by name"],
    ["https://169.254.169.254/latest/meta-data/", "cloud metadata (link-local)"],
    ["https://10.1.2.3/secret", "10/8 private"],
    ["https://192.168.0.1/", "192.168/16 private"],
    ["https://172.16.5.5/", "172.16/12 private"],
    ["https://[::1]/", "loopback v6"],
    ["https://metadata.google.internal/", "metadata hostname resolving private"],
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
    try { await guardedFetch("https://[fd00::1]/", {}, { transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok("refuses unique-local IPv6 literal", /private\/internal/.test(reason), reason);
  }

  // Round-2 re-audit (Dec 2026): the old classifier matched only "fe8…", so
  // fe90::1–febf::1 — still inside fe80::/10 link-local — walked straight
  // through. Every quarter of that /10 must now be caught, by literal and via DNS.
  for (const ip of ["fe80::1", "fe90::1", "fea0::1", "febf::1"]) {
    attempts.length = 0;
    let reason = "";
    try { await guardedFetch(`https://[${ip}]/`, {}, { transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok(`refuses link-local IPv6 literal ${ip}`, /private\/internal/.test(reason) && attempts.length === 0, reason || "ALLOWED — connected!");
    reason = "";
    try { await guardedFetch("https://link-local.example/", {}, { resolve: async () => [ip], transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok(`refuses a hostname resolving to ${ip}`, /private\/internal/.test(reason) && attempts.length === 0, reason || "ALLOWED — connected!");
  }
  {
    attempts.length = 0;
    let reason = "";
    try { await guardedFetch("https://198.18.0.1/", {}, { transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok("refuses 198.18.0.0/15 benchmarking range", /private\/internal/.test(reason) && attempts.length === 0, reason || "ALLOWED — connected!");
  }

  // Transport honesty (round-2): the scheme, not the port number, decides TLS.
  // An https URL on a non-443 port must be handed to the transport flagged
  // https — otherwise the guard would silently speak plaintext to a TLS seller.
  {
    let seen: any = null;
    await guardedFetch("https://seller.example:8443/api", {}, {
      resolve: async () => ["93.184.216.34"],
      transport: async (o: any) => { seen = o; return { status: 200, headers: {}, text: "ok" }; },
    });
    ok("https on port 8443 is carried as HTTPS, not downgraded by port", seen?.https === true && seen?.port === 8443, JSON.stringify({ https: seen?.https, port: seen?.port }));
    let floorReason = "";
    seen = null;
    try {
      await guardedFetch("http://seller.example:8080/api", {}, {
        resolve: async () => ["93.184.216.34"],
        transport: async (o: any) => { seen = o; return { status: 200, headers: {}, text: "ok" }; },
      });
    } catch (e) { floorReason = (e as Error).message; }
    ok("http to a PUBLIC host is refused by the https floor (P1.1)", /payments require https/.test(floorReason) && !seen?.https, floorReason || "sent in the clear");
    seen = null;
    await guardedFetch("http://seller.example:8080/api", {}, {
      requireHttps: false, // explicit, greppable opt-out — the ONLY door http can ever come through
      resolve: async () => ["93.184.216.34"],
      transport: async (o: any) => { seen = o; return { status: 200, headers: {}, text: "ok" }; },
    });
    ok("with the explicit opt-out, plain http on 8080 stays http (no accidental TLS)", seen?.https === false && seen?.port === 8080, JSON.stringify({ https: seen?.https, port: seen?.port }));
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
    if (req.url === "/multibyte") {
      // 60 "é" = 120 bytes but 60 UTF-16 code units; written ONE BYTE AT A
      // TIME so every character is split across two data events (4.1).
      const body = Buffer.from("é".repeat(60), "utf8");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      let i = 0;
      const tick = () => {
        if (i >= body.length) return res.end();
        res.write(body.subarray(i, i + 1)); i += 1;
        setImmediate(tick);
      };
      tick();
      return;
    }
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
    ok("loopback is REFUSED unless the caller opts in", /private\/internal|payments require https/.test(reason), reason || "connected anyway");
    reason = "";
    try { await guardedFetch(`https://127.0.0.1:${port}/api`, {}, {}); } catch (e) { reason = (e as Error).message; }
    ok("loopback over https is refused on the ADDRESS alone", /private\/internal/.test(reason), reason || "connected anyway");
    const r = await guardedFetch(base + "/api", { method: "POST", body: "hello", headers: { "x-payment": "{\"intent\":1}" } }, { allowPrivate: true });
    const j: any = await r.json();
    ok("with allowPrivate, POST + custom headers arrive", r.status === 402 && j.body === "hello" && j.payHeader.includes("intent"), JSON.stringify(j));
    const pay = r.headers.get("X-Payment");
    ok("response headers are readable the fetch way", !!pay && pay.includes("maxAmountRequired"), String(pay));
    const moved = await guardedFetch(base + "/moved", {}, { allowPrivate: true });
    ok("a 302 is an ANSWER, never chased", moved.status === 302 && hits.length === 2, `status ${moved.status}, server hits ${hits.length}`);
  }

  {
    // 4.1 (round-5): the cap is BYTES. 120 bytes of multibyte text under a
    // 200-byte cap must arrive intact even when every character is split
    // across chunk boundaries (old code decoded per-chunk → U+FFFD garbage),
    // and the same body under a 100-byte cap must REJECT — the old string
    // counter saw "60" and waved 120 real bytes through.
    const big = await guardedFetch(base + "/multibyte", {}, { allowPrivate: true, maxBytes: 200 });
    const txt = await big.text();
    ok("multibyte body split across chunks decodes exactly", txt === "é".repeat(60), JSON.stringify(txt.slice(0, 40)));
    let reason = "";
    try { await guardedFetch(base + "/multibyte", {}, { allowPrivate: true, maxBytes: 100 }); } catch (e) { reason = (e as Error).message; }
    ok("byte cap fires where the old char-count cap slept", /exceeded the 100-byte cap/.test(reason), reason || "accepted 120 bytes under a 100-byte cap");
  }
  srv.close();

  // -------------------------------------------------- P1.1: floor, timeouts, types
  {
    // The https floor applies to PUBLIC hosts too — privacy was never the only
    // reason plaintext is dangerous; on-path readers don't need to be inside.
    attempts.length = 0;
    let reason = "";
    try { await guardedFetch("http://93.184.216.34/", {}, { transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok("http to a public IP literal is refused by the floor", /payments require https/.test(reason) && attempts.length === 0, reason || "sent");
    // allowPrivate alone (a dev harness reaching localhost) also opens http —
    // but requireHttps:true clamps it back even then: belt AND braces.
    reason = "";
    try { await guardedFetch("http://127.0.0.1:9/", {}, { allowPrivate: true, requireHttps: true, transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok("requireHttps:true overrides even the allowPrivate escape", /payments require https/.test(reason), reason || "sent");
  }
  {
    // A hanging DNS must not hang the buy path forever.
    const t0 = Date.now();
    let reason = "";
    try {
      await guardedFetch("https://slow-dns.example/", {}, {
        timeoutMs: 250,
        resolve: () => new Promise<string[]>(() => {}),
        transport: fakeTransport,
      });
    } catch (e) { reason = (e as Error).message; }
    const dt = Date.now() - t0;
    ok("a hanging resolver is cut off by the DNS deadline", /DNS lookup .* exceeded/.test(reason) && dt < 3000, `reason: ${reason || "allowed"}, ${dt}ms`);
  }
  {
    // Content-type gate: a declared non-JSON answer is refused; declared JSON
    // parses; undeclared parses anyway (real x402 headers omit it).
    const mock = (ct: string | null) => async () => ({
      status: 200,
      headers: ct ? { "content-type": ct } : {},
      text: '{"looks":"json"}',
    });
    const opt = { resolve: resolve(["93.184.216.34"]) };
    let r = await guardedFetch("https://a.example/", {}, { ...opt, transport: mock("text/html; charset=utf-8") });
    let reason = "";
    try { await r.json(); } catch (e) { reason = (e as Error).message; }
    ok("a declared text/html body is REFUSED by json()", /refusing to parse/.test(reason), reason || "parsed");
    r = await guardedFetch("https://a.example/", {}, { ...opt, transport: mock("application/json") });
    ok("declared application/json parses", (await r.json() as any).looks === "json");
    r = await guardedFetch("https://a.example/", {}, { ...opt, transport: mock(null) });
    ok("undeclared content-type still parses (x402 headers omit it)", (await r.json() as any).looks === "json");
  }
  {
    // Userinfo trickery: http://evil@public/ must judge and connect the HOST,
    // never the userinfo badge.
    let hostSeen = "", authSeen = "";
    await guardedFetch("https://***@seller.example/api", {}, {
      resolve: resolve(["93.184.216.34"]),
      transport: async (o: any) => { hostSeen = o.host; authSeen = String((o.headers as any).authorization ?? ""); return { status: 200, headers: {}, text: "ok" }; },
    });
    ok("userinfo never reaches the host or the headers", hostSeen === "seller.example" && authSeen === "", `host=${hostSeen} auth=${authSeen || "(none)"}`);
    attempts.length = 0;
    let reason = "";
    try { await guardedFetch("https://***@127.0.0.1/admin", {}, { transport: fakeTransport }); } catch (e) { reason = (e as Error).message; }
    ok("a private address behind userinfo is still refused", /private\/internal/.test(reason) && attempts.length === 0, reason || "connected!");
  }

  console.log(fails ? `\n${fails} FAILURES` : "\nall good");
  process.exit(fails ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
