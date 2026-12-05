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

export function isPrivateIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a === 169 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    return s === "::1" || s === "::" || s.startsWith("fe8") || s.startsWith("fc") || s.startsWith("fd")
      || s.startsWith("ff") || (s.startsWith("::ffff:") && isPrivateIp(s.slice(7)));
  }
  return true;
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
