// check.paydlux.com core: probe a candidate 402 endpoint SAFELY and parse its terms.
// Discipline (same as the phone signer): refuse everything we cannot fully parse; pin the
// validated IP; never follow redirects; injectable resolve+transport so tests never touch
// the real network unless a check says LIVE.
import dns from "node:dns/promises";
import net from "node:net";
import https from "node:https";
import http from "node:http";
import { URL } from "node:url";

export type Resolver = (host: string) => Promise<string[]>;
export type Transport = (o: { ip: string; host: string; path: string; https: boolean; timeoutMs: number })
  => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string } | "timeout">;

export type ProbeSecurity = { resolvedIp: string | null; privateTargetRefused: boolean };

export type ProbeTerms = {
  headerName: string;
  payTo: string | null;
  assetCode: string | null;
  assetIssuer: string | null;
  maxAmountParts: string;
  network: string | null;
  scheme: string | null;
  unparsedKeys: string[];
};

export type ProbeResult =
  | { verdict: "PAYABLE"; security: ProbeSecurity; terms: ProbeTerms }
  | { verdict: "NOT_PAYABLE"; reason: string; security: ProbeSecurity }
  | { verdict: "UNREADABLE"; reason: string; security: ProbeSecurity; unparsedKeys?: string[] }
  | { verdict: "REFUSED"; reason: string; security: ProbeSecurity };

/**
 * Everything that must never be probed/fetched: loopback, RFC1918, link-local,
 * CGNAT, ULA, multicast — AND every special-purpose range (benchmarking,
 * documentation, discard-only, plus 6to4/Teredo/NAT64 which can ENCODE a
 * private IPv4 inside an apparently public IPv6). An SSRF guard may over-block
 * public oddities; it may never under-block a private shape. The round-2 AI
 * re-audit (Dec 2026) reproduced `fe90::1`/`fea0::1`/`febf::1` slipping past a
 * `startsWith("fe8")` test, so IPv6 is parsed into numeric groups, never
 * prefix-matched as text.
 */
function v6Groups(ip: string): number[] | null {
  const s = ip.toLowerCase();
  if (s.split("::").length > 2) return null;
  let head: string[], tail: string[] | null;
  if (s.includes("::")) {
    const [h, t] = s.split("::");
    head = h ? h.split(":") : [];
    tail = t ? t.split(":") : [];
  } else {
    head = s.split(":");
    tail = null;
  }
  const v4ToGroups = (v4: string): [number, number] | null => {
    if (net.isIP(v4) !== 4) return null;
    const [a, b, c, d] = v4.split(".").map(Number);
    return [(a << 8) | b, (c << 8) | d];
  };
  const toks = [...head];
  if (toks.length && toks[toks.length - 1].includes(".")) {
    const g = v4ToGroups(toks[toks.length - 1]!);
    if (!g) return null;
    toks.splice(toks.length - 1, 1, g[0].toString(16), g[1].toString(16));
  }
  const tailToks = tail ? [...tail] : [];
  if (tailToks.length && tailToks[tailToks.length - 1]!.includes(".")) {
    const g = v4ToGroups(tailToks[tailToks.length - 1]!);
    if (!g) return null;
    tailToks.splice(tailToks.length - 1, 1, g[0].toString(16), g[1].toString(16));
  }
  const groups: number[] = [];
  const fill = tail === null ? 0 : 8 - (toks.length + tailToks.length);
  if (tail !== null && fill < 0) return null;
  for (const t of toks) groups.push(t === "" ? 0 : parseInt(t, 16));
  for (let i = 0; i < fill; i++) groups.push(0);
  for (const t of tailToks) groups.push(t === "" ? 0 : parseInt(t, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isFinite(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

export function isPrivateIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 // 0.0.0.0/8 "this host"
      || a === 10 // RFC1918
      || a === 127 // loopback
      || a === 169 && b === 254 // link-local (cloud metadata lives here)
      || (a === 172 && b >= 16 && b <= 31) // RFC1918
      || (a === 192 && b === 168) // RFC1918
      || (a === 100 && b >= 64 && b <= 127) // CGNAT
      || (a === 198 && (b === 18 || b === 19)) // 198.18.0.0/15 benchmarking (round-2 gap)
      || a === 192 && b === 0 // 192.0.0.0/24 IETF + 192.0.2.0/24 TEST-NET-1
      || (a === 198 && b === 51) // 198.51.100.0/24 TEST-NET-2
      || (a === 203 && b === 0) // 203.0.113.0/24 TEST-NET-3
      || a >= 224; // multicast (224-239) + reserved (240-255)
  }
  const g = v6Groups(ip);
  if (!g) return true; // unparseable IPv6: fail closed, like an unresolvable name
  const [g0, g1] = g as [number, number, number, number, number, number, number, number];
  const allZero = g.every((x) => x === 0);
  const loopback = g[7] === 1 && g.slice(0, 7).every((x) => x === 0);
  return loopback || allZero
    || (g0 & 0xfe00) === 0xfe00 // fe00::/9 is all unassigned or special: fe80::/10 link-local (fe80–febf, the round-2 gap), deprecated fec0 site-local, and dead space — nothing public may live here
    || (g0 & 0xfe00) === 0xfc00 // fc00::/7 unique-local
    || (g0 & 0xff00) === 0xff00 // ff00::/8 multicast
    || g0 === 0x0100 // 100::/64 discard-only
    || g0 === 0x2001 && g1 === 0x0000 // Teredo (embeds obfuscated v4, can reach private)
    || g0 === 0x2001 && g1 === 0x0db8 // 2001:db8::/32 documentation
    || g0 === 0x2002 // 6to4 embeds ANY v4: 2002:7f00:1 == 127.0.0.1
    || g0 === 0x0064 && g1 === 0xff9b // NAT64 well-known: embeds any v4, incl. private
    || (g0 === 0 && g1 === 0 && (g[2] === 0xffff || g[2] === 0)); // IPv4-mapped/compatible — the v4 check already saw the embedded form; the pure ::x.x.x.x / ::ffff:x.x.x.x cases arrive via v6Groups' v4 splice and land in the loopback/RFC1918 tests above ONLY if we re-check:
}


const CAP = 1_048_576, TIMEOUT = 8_000;
const PAY_HEADERS = ["x-payment", "x-payment-required", "x-payment-requirements", "payment-required", "x-payment-tokens", "payment"];

// x402 v2 sends the terms as base64(JSON), not raw JSON — decode-then-parse.
// The offers live in accepts[]; we read the first (the one a client is told to pay).
const KNOWN_ASSETS: Record<string, string> = {
  // USDC across the chains x402 traffic actually lives on
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "USDC", // Base
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC", // Ethereum
  "0xaf88d065e77c8cc2239327c5edb3a432268e5831": "USDC", // Arbitrum
  "0x2791bca1f2de4661ed88a30c99a7a9449aa84174": "USDC", // Polygon (bridged)
  "0xc2132d05d31c914a87c6611c10748aeb04b58e8f": "USDC", // Polygon
  "0x0b2c6862f47e5102061e4e567665488a6bbf3ea7": "USDC", // Avalanche Bridged
  "epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v": "USDC", // Solana
};

export function parsePayHeader(raw: string): Omit<ProbeTerms, "headerName"> | null {
  let j: any;
  try { j = JSON.parse(raw); }
  catch {
    try { j = JSON.parse(Buffer.from(raw.trim(), "base64").toString("utf8")); } catch { return null; }
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const acc = Array.isArray(j.accepts) && j.accepts.length ? j.accepts[0]
    : Array.isArray(j.accepted) && j.accepted.length ? j.accepted[0] : j;   // x402 v2 / v1 batch or single
  const asset = acc.asset ?? acc.token ?? j.asset ?? j.token;
  const known = new Set(["scheme", "schemeId", "network", "maxAmountRequired", "max_amount", "minAmount",
    "payTo", "pay_to", "asset", "token", "accepted", "accepts", "resource", "mimeType", "maxTimeSeconds",
    "maxTimeoutSeconds", "version", "x402Version", "extra", "memo", "order", "mode", "note", "error", "amount"]);
  let code = typeof asset === "object" && asset ? asset.code ?? null : typeof asset === "string" ? (asset.includes(":") ? asset.split(":")[0] : asset) : null;
  const issuer = typeof asset === "object" && asset ? asset.issuer ?? null : typeof asset === "string" && asset.includes(":") ? asset.split(":")[1] : null;
  if (typeof code === "string" && /^0x[0-9a-fA-F]{40}$/.test(code))
    code = KNOWN_ASSETS[code.toLowerCase()] ?? (code.slice(0, 6) + "…" + code.slice(-4)); // token contracts → a readable name
  const amtE = acc.maxAmountRequired ?? acc.max_amount ?? j.maxAmountRequired ?? j.minAmount ?? acc.amount ?? j.amount;
  // x402 v2 "amount" is atomic units (6 decimals for USDC); v1/maxAmountRequired is decimal.
  const atomic = amtE != null && acc.maxAmountRequired == null && acc.max_amount == null && j.maxAmountRequired == null && j.minAmount == null;
  if (amtE == null || code == null || !(acc.payTo ?? acc.pay_to ?? j.payTo)) return null; // half-parsed → refuse to vouch
  let amt: string | number = amtE;
  if (atomic && code === "USDC" && /^\d+$/.test(String(amtE))) amt = (Number(amtE) / 1e6).toString();
  return { payTo: String(acc.payTo ?? acc.pay_to ?? j.payTo),
    assetCode: String(code), assetIssuer: issuer == null ? null : String(issuer),
    maxAmountParts: String(amt), network: acc.network ? String(acc.network) : j.network ? String(j.network) : null,
    scheme: acc.scheme ? String(acc.scheme) : acc.schemeId ? String(acc.schemeId) : j.scheme ? String(j.scheme) : null,
    unparsedKeys: Object.keys(j).filter(k => !known.has(k)),
  };
}

const defaultTransport: Transport = (o) => new Promise((res, rej) => {
  const mod = o.https ? https : http;
  const req = mod.request({
    hostname: o.ip, port: o.https ? 443 : 80, path: o.path, method: "GET",
    servername: o.host, headers: { host: o.host, accept: "application/json" }, timeout: o.timeoutMs,
  }, (r) => {
    let buf = "", over = false;
    r.on("data", (c) => { buf += c; if (buf.length > CAP) { over = true; r.destroy(); } });
    r.on("end", () => res({ status: r.statusCode ?? 0, headers: r.headers, text: over ? "" : buf }));
  });
  req.on("timeout", () => { req.destroy(); res("timeout"); });
  req.on("error", rej);
  req.end();
});

export async function probeEndpoint(
  url: string,
  opts: { resolve?: Resolver; transport?: Transport } = {},
): Promise<ProbeResult> {
  const sec: ProbeSecurity = { resolvedIp: null, privateTargetRefused: false };
  let u: URL;
  try { u = new URL(url); } catch { return { verdict: "REFUSED", reason: "not a valid URL", security: sec }; }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    return { verdict: "REFUSED", reason: "only http(s) schemes", security: sec };

  let ip: string;
  const host = u.hostname.replace(/^\[|\]$/g, ""); // WHATWG keeps brackets on IPv6 hosts
  if (net.isIP(host)) ip = host;
  else {
    let addrs: string[];
    try { addrs = await (opts.resolve ?? dns.resolve)(host); }
    catch { return { verdict: "REFUSED", reason: "DNS resolution failed", security: sec }; }
    if (!addrs.length) return { verdict: "REFUSED", reason: "no DNS records", security: sec };
    if (addrs.some(isPrivateIp))
      return { verdict: "REFUSED", reason: "hostname resolves to a private/internal address", security: { ...sec, privateTargetRefused: true } };
    ip = addrs[0];
  }
  if (isPrivateIp(ip))
    return { verdict: "REFUSED", reason: "target address is private/internal", security: { ...sec, privateTargetRefused: true } };
  sec.resolvedIp = ip;

  let body: Awaited<ReturnType<Transport>>;
  try { body = await (opts.transport ?? defaultTransport)({ ip, host: u.host, path: u.pathname + u.search, https: u.protocol === "https:", timeoutMs: TIMEOUT }); }
  catch (e) { return { verdict: "NOT_PAYABLE", reason: "connection error: " + String(e), security: sec }; }
  if (body === "timeout") return { verdict: "REFUSED", reason: "8s timeout", security: sec };

  if (body.status >= 300 && body.status < 400)
    return { verdict: "REFUSED", reason: "server sent a redirect — we do not follow redirects", security: sec };
  if (body.status !== 402)
    return { verdict: "NOT_PAYABLE", reason: `server answered ${body.status || "no response"}, not 402 Payment Required`, security: sec };

  const hdrs = PAY_HEADERS.filter(h => body.headers[h] !== undefined);
  if (!hdrs.length)
    return { verdict: "NOT_PAYABLE", reason: "answered 402 but carries no payment-terms header we know", security: sec };
  // Some senders ship a version marker (x-payment-requirements: x402) next to
  // the real envelope — try every candidate and take the first that parses.
  let hdr = hdrs[0], terms: Omit<ProbeTerms, "headerName"> | null = null;
  for (const h of hdrs) {
    terms = parsePayHeader(String(body.headers[h]));
    if (terms) { hdr = h; break; }
  }
  if (!terms)
    // UNREADABLE is its own state, deliberately NOT NOT_PAYABLE: an
    // unparseable header is usually OUR parser gap on a legitimate endpoint
    // (a fixable thing), while NOT_PAYABLE is a fact about the endpoint
    // (there is nothing there to pay). Same label, opposite fixes — a gate
    // that conflates them gets widened by attrition until the third state
    // quietly means "pass". (Design point credited to @mickyarun on dev.to.)
    return { verdict: "UNREADABLE", reason: `answered 402 with ${hdr}, but its terms do not fully parse — we refuse to vouch for what we cannot read; this may be our parser gap, not the endpoint's fault`, security: sec };
  return { verdict: "PAYABLE", security: sec, terms: { ...terms, headerName: hdr } };
}
