// Guarded outbound HTTP for the buyer side (SDK agent + MCP server).
//
// The endpoint-probe (check.paydlux.com) already had the right discipline:
// resolve first, refuse private/internal targets, pin the connection to the
// validated IP, never follow redirects. But the buying paths — PaydluxAgent.get
// and the MCP payment-status tool — used the plain fetch(), so a hostile seller
// (or a prompt-injected agent instruction) could point the buyer's machine at
// localhost, a private network, or a cloud metadata address. (PDX-02, Dec 2026
// repo audit.) This is the one HTTP client those paths now share.
//
// The response object is deliberately small but fetch-shaped (ok, status,
// headers.get, text, json) so callers cannot tell the difference.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { isPrivateIp } from "./endpoint-probe.ts";

export type NetGuard = {
  /** dev/CI escape hatch: let loopback/private targets through. Off by default. */
  allowPrivate?: boolean;
  /** injectable DNS (tests; same shape as the probe) */
  resolve?: (host: string) => Promise<string[]>;
  /** injectable transport (tests never touch the real network) */
  transport?: (o: { host: string; port: number; path: string; method: string; body?: string; headers: Record<string, string>; timeoutMs: number; https: boolean; maxBytes: number })
    => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>;
  maxBytes?: number;
  timeoutMs?: number;
  /**
   * P1.1: refuse plain http. Money travels in these requests — a seller
   * endpoint on http is a seller whose traffic anyone on-path can read and
   * rewrite. REQUIRED by default; the only opt-out is the same explicit
   * allowPrivate a dev/CI harness already declares to reach localhost.
   */
  requireHttps?: boolean;
};

export type GuardedResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
};

const MAX_BYTES = 8_388_608, TIMEOUT = 15_000;

const defaultTransport: NonNullable<NetGuard["transport"]> = (o) => new Promise((res, rej) => {
  // The SCHEME picks the transport, never the port. A seller endpoint on
  // https:8443 must be spoken to over TLS; deciding by `port === 443` would
  // have sent it as plain HTTP in the open. (Found by the round-2 re-audit,
  // Dec 2026 — it was port-based until then.)
  const mod = o.https ? https : http;
  // Host header must carry a non-default port (PDX-16, round-3): virtual hosts
  // and TLS frontends route on it, and an omitted port is a wrong request.
  const hostHeader = o.port && o.port !== 80 && o.port !== 443 ? `${o.host}:${o.port}` : o.host;
  // The lookup override is the pin: the TLS identity, SNI and Host header all
  // keep the real hostname (so certificates verify normally), while the
  // kernel is never allowed to re-resolve to a different, possibly private IP.
  const { "x-paydl-pin-ip": pin, ...clean } = o.headers;
  clean.host = hostHeader;
  const pinned = String(pin ?? "");
  const req = mod.request({
    host: o.host, port: o.port, path: o.path, method: o.method,
    headers: clean,
    lookup: ((_: string, __: unknown, cb: (e: NodeJS.ErrnoException | null, address?: string, family?: number) => void) => {
      if (!pinned) return cb(new Error("no pinned address"));
      cb(null, pinned, net.isIP(pinned) === 6 ? 6 : 4);
    }) as unknown as undefined,
    timeout: o.timeoutMs,
  }, (r) => {
    // 4.1 (round-5): bytes, not JavaScript string length — `buf += chunk`
    // counted UTF-16 code units (a multibyte body fits MORE money than the
    // cap claims) and decoded each chunk alone, corrupting characters that
    // span chunk boundaries. Accumulate Buffers, count real bytes, decode once
    // at the end, and REJECT explicitly when the cap breaks: a caller must
    // never be handed a truncated body with a 200 and no explanation.
    const cap = o.maxBytes > 0 ? o.maxBytes : MAX_BYTES;
    const chunks: Buffer[] = [];
    let bytes = 0, done = false;
    r.on("data", (c: Buffer) => {
      if (done) return;
      bytes += c.length;
      if (bytes > cap) {
        done = true;
        r.destroy();
        rej(new Error(`response from ${hostHeader} exceeded the ${cap}-byte cap — refusing to hand over a truncated body`));
        return;
      }
      chunks.push(c);
    });
    r.on("end", () => { if (!done) { done = true; res({ status: r.statusCode ?? 0, headers: r.headers, text: Buffer.concat(chunks).toString("utf8") }); } });
    r.on("aborted", () => { if (!done) { done = true; rej(new Error("response aborted mid-stream")); } });
  });
  req.on("timeout", () => { req.destroy(); rej(new Error("request timed out")); });
  req.on("error", rej);
  if (o.body) req.write(o.body);
  req.end();
});

/**
 * fetch() with the probe's security stance: http(s) only, refuse hostnames
 * that resolve to private/internal addresses, connect only to the validated IP,
 * and never follow a redirect (a 3xx is returned to the caller as an answer,
 * never chased to a new destination).
 */
export async function guardedFetch(
  url: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
  guard: NetGuard = {},
): Promise<GuardedResponse> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`not a valid URL: ${url}`); }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new Error(`refusing ${u.protocol} — only http(s) targets`);
  // P1.1: https is the production floor. A plaintext request carrying a
  // payment proof is readable AND rewritable on-path; only a harness that
  // explicitly opted into private/dev endpoints may speak http.
  if (u.protocol !== "https:" && (guard.requireHttps ?? !guard.allowPrivate))
    throw new Error(`refusing ${url} — payments require https (a dev harness may opt out with allowPrivate)`);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port on ${url}`);

  // Resolve first, judge, then pin. (When the host is already an IP, judge it directly.)
  let ip: string;
  if (net.isIP(host)) ip = host;
  else {
    let addrs: string[];
    // P1.1: DNS gets an explicit deadline too — a hanging resolver must not
    // hang the buy path (the transport timeout only starts AFTER resolution).
    // NOTE: the timer is NOT unref'd on purpose — an unref'd timer is no
    // anchor, and a hanging resolve would let the process exit silently.
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      addrs = await Promise.race([
        (guard.resolve ?? dns.resolve)(host),
        new Promise<never>((_, rej) => { dnsTimer = setTimeout(() => rej(new Error(`DNS lookup for ${host} exceeded ${guard.timeoutMs ?? TIMEOUT}ms`)), guard.timeoutMs ?? TIMEOUT); }),
      ]);
    }
    catch (e) { throw e instanceof Error && e.message.includes("DNS") ? e : new Error(`DNS resolution failed for ${host}`); }
    finally { clearTimeout(dnsTimer); }
    if (!addrs.length) throw new Error(`no DNS records for ${host}`);
    if (addrs.some(isPrivateIp))
      throw new Error(`${host} resolves to a private/internal address — refusing`);
    ip = addrs[0];
  }
  if (!guard.allowPrivate && isPrivateIp(ip))
    throw new Error(`target ${host} is a private/internal address — refusing`);

  const headers: Record<string, string> = { host, accept: "application/json", ...(init.headers ?? {}) };
  const res = await (guard.transport ?? defaultTransport)({
    host, port, path: u.pathname + u.search, method: init.method ?? "GET",
    body: init.body, headers: { ...headers, "x-paydl-pin-ip": ip },
    timeoutMs: guard.timeoutMs ?? TIMEOUT, https: u.protocol === "https:",
    maxBytes: guard.maxBytes ?? MAX_BYTES,
  });
  const text = res.text;
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    headers: {
      get: (n: string) => {
        const v = res.headers[n.toLowerCase()];
        return Array.isArray(v) ? v[0] ?? null : v ?? null;
      },
    },
    text: async () => text,
    // P1.1: a 200 of HTML is not an answer, however politely it is wrapped.
    // If the server declared a content-type, it must say JSON; parse anyway
    // when it declared nothing (plenty of real x402 headers do).
    json: async () => {
      const ct = (res.headers["content-type"] ?? res.headers["Content-Type"] ?? "").toString();
      if (ct && !/json/i.test(ct))
        throw new Error(`expected JSON but ${host} answered ${ct.split(";")[0]} — refusing to parse`);
      return JSON.parse(text);
    },
  };
}
