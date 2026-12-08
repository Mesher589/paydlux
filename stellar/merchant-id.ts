// merchant-id.ts — domain-bound merchant identity (P2, owner decision 2026-12-08).
//
// The problem this answers: an approval screen showing `GAXYZ…` asks a human
// to approve a STRING, not a WHO. The decision (of the owner, same day) set
// the bar: identity must be PROVABLE, not promised — no KYC, no stored
// personal data, no third party, no new trust. Domain control is exactly the
// proof available: whoever answers for `shop.example` publishes a binding
// signed by the Stellar account that binding names, and anyone can re-check
// it at any time.
//
// The protocol, in full:
//   URL     https://<domain>/.well-known/paydlux.json   (https only — same floor
//                                                          as every money request)
//   file    { version: 1, network, domain, account, signature }
//   payload `paydlux-binding-v1|<network>|<account>|<domain>` — the SHA-256 of
//           that exact string is what the account's key signs (base64).
//
// What a verified binding PROVES: the holder of <account>'s secret key, on
// <network>, vouches for <domain>. That's the whole claim.
// What it does NOT prove, and no display may ever imply: that the business is
// honest, delivers, or deserves the money. Verified is never trusted.
//
// Fetch rules (round-2 SSRF lessons apply to every URL a human typed):
// resolution goes through guardedFetch — private targets refused, DNS pinned,
// no redirect chasing, https required. A merchant "domain" is untrusted input
// like a seller URL, and is treated that way.

import { createHash } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { guardedFetch, type NetGuard } from "./net-guard.ts";
import { normalizeMerchantDomain } from "./policy.ts";

/** The domain gate lives in ONE place (policy.ts, next to the sanitizer that
 *  must agree with it); re-exported here so callers of this module see it. */
export const normalizeDomain = normalizeMerchantDomain;

export const BINDING_VERSION = 1;
export const WELL_KNOWN_PATH = "/.well-known/paydlux.json";
const MAX_FILE_BYTES = 16_384; // a binding is ~300 bytes; anything megabyte-sized is not a binding

export type BindingFile = {
  version: number;
  network: string;
  domain: string;
  account: string;
  signature: string;
};

export type VerifyResult =
  | { status: "bound"; account: string; domain: string; network: string }
  | { status: "unbound"; reason: string }        // no file — a claim, not a crime
  | { status: "invalid"; reason: string }        // a file that lies or is broken
  | { status: "refused"; reason: string };       // the domain is not fetchable at all (private target, http, DNS)

// v1 domain rules — including the reason ASCII-only is a *feature* (see
// normalizeMerchantDomain in policy.ts, the single source).

/** The one canonical payload string. Golden-pinned in merchant-id-check. */
export function bindingPayload(network: string, account: string, domain: string): string {
  return `paydlux-binding-v1|${network}|${account}|${domain}`;
}

function bindingHash(network: string, account: string, domain: string): Buffer {
  return createHash("sha256").update(bindingPayload(network, account, domain)).digest();
}

/**
 * Produce the /.well-known/paydlux.json a merchant must publish. The secret
 * key never leaves the caller's process — the CLI that calls this reads it
 * from a 0600 key file and prints only the public result.
 */
export function createBinding(opts: { seed: string; domain: string; network: string }):
  { file: BindingFile } | { error: string } {
  const domain = normalizeDomain(opts.domain);
  if (!domain) return { error: `"${opts.domain}" is not a plain domain we can bind (letters, digits, hyphen, at least one dot; no IP, no port, no underscore)` };
  if (opts.network !== "testnet" && opts.network !== "public") return { error: `network must be "testnet" or "public", got "${opts.network}"` };
  let kp: Keypair;
  try { kp = Keypair.fromSecret(opts.seed.trim()); }
  catch { return { error: "the seed given does not open an account (S… secret key expected)" }; }
  const account = kp.publicKey();
  const signature = Buffer.from(kp.sign(bindingHash(opts.network, account, domain))).toString("base64");
  return { file: { version: BINDING_VERSION, network: opts.network, domain, account, signature } };
}

/** Verify a binding file's own claims — no network needed, no network trust assumed. */
export function checkBindingFile(file: unknown, expectDomain: string, expectNetwork: string):
  { ok: true; account: string } | { ok: false; reason: string } {
  const f = file as BindingFile;
  if (!f || typeof f !== "object") return { ok: false, reason: "not an object" };
  if (f.version !== BINDING_VERSION) return { ok: false, reason: `version ${String(f.version)} — this build speaks v${BINDING_VERSION}` };
  if (typeof f.account !== "string" || typeof f.signature !== "string") return { ok: false, reason: "missing account or signature" };
  if (f.signature.length > 128) return { ok: false, reason: "signature field absurdly long" };
  // The file must speak of the domain and network we asked about: a binding
  // copied from another domain (or chain) is a replay, not an answer.
  if (f.domain !== expectDomain) return { ok: false, reason: `the file binds "${String(f.domain)}", not "${expectDomain}" — a copied binding proves nothing about this domain` };
  if (f.network !== expectNetwork) return { ok: false, reason: `the file binds network "${String(f.network)}", not "${expectNetwork}" — testnet signatures mean nothing on mainnet and vice versa` };
  let kp: Keypair;
  try { StrKey.decodeEd25519PublicKey(f.account); kp = Keypair.fromPublicKey(f.account); }
  catch { return { ok: false, reason: "account is not a valid G… ed25519 public key" }; }
  let sig: Buffer;
  try { sig = Buffer.from(f.signature, "base64"); } catch { return { ok: false, reason: "signature is not base64" }; }
  if (sig.length !== 64) return { ok: false, reason: `signature is ${sig.length} bytes, not 64` };
  if (!kp.verify(bindingHash(expectNetwork, f.account, expectDomain), sig))
    return { ok: false, reason: "signature does NOT verify — the account named never signed this domain (file tampered, or key never vouched)" };
  return { ok: true, account: f.account };
}

/**
 * Ask a domain who it is. `guard` is the SSRF posture — production never
 * passes one (defaults: https, no private targets, pinned DNS, no redirects);
 * tests inject resolve+transport and never touch the real network.
 */
export async function verifyBinding(domainRaw: unknown, network: string, deps: {
  guard?: NetGuard; timeoutMs?: number;
} = {}): Promise<VerifyResult> {
  const domain = normalizeDomain(domainRaw);
  if (!domain) return { status: "refused", reason: `"${String(domainRaw)}" is not a plain domain we will fetch` };
  if (network !== "testnet" && network !== "public") return { status: "refused", reason: `network must be "testnet" or "public"` };
  let r: Awaited<ReturnType<typeof guardedFetch>>;
  try {
    r = await guardedFetch(`https://${domain}${WELL_KNOWN_PATH}`, { method: "GET" },
      { ...deps.guard, maxBytes: MAX_FILE_BYTES, timeoutMs: deps.timeoutMs ?? 8_000 });
  } catch (e) {
    return { status: "refused", reason: (e as Error).message };
  }
  if (!r.ok) {
    if (r.status === 404 || r.status === 410) return { status: "unbound", reason: `no binding file at ${domain}${WELL_KNOWN_PATH} (HTTP ${r.status})` };
    return { status: "invalid", reason: `binding fetch got HTTP ${r.status}` };
  }
  const text = await r.text().catch(() => "");
  if (text.length > MAX_FILE_BYTES) return { status: "invalid", reason: "binding file exceeds 16 KB — that is not a binding" };
  let file: unknown;
  try { file = JSON.parse(text); } catch { return { status: "invalid", reason: "binding file is not JSON" }; }
  const v = checkBindingFile(file, domain, network);
  if (!v.ok) return { status: "invalid", reason: v.reason };
  return { status: "bound", account: v.account, domain, network };
}

/**
 * The display line — the whole point of the feature, kept honest:
 * verified reads `shop.example ✓ domain-verified`, never "trusted";
 * unbound reads `domain not verified (no binding file)`, so the human
 * always sees which kind of payee is in front of them.
 */
export function merchantLabel(account: string, binding: VerifyResult | null | undefined): string {
  if (binding?.status === "bound") return `${binding.domain} ✓ domain-verified · ${account}`;
  if (!binding || binding.status === "unbound") return `domain not verified · ${account}`;
  return `domain claim FAILED (${binding.status}: ${binding.reason}) · ${account}`;
}
