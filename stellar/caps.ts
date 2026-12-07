// P1.2: approval links as revocable, expiring capabilities.
//
// Before this, the portal had ONE static shared secret (`portalKey`). Everyone
// who ever held a link held it forever: a lost phone, a forwarded screenshot,
// or an ex-employee all revoked exactly one way — pick a new key, regenerate
// every link, and hope nobody was mid-decision. And there was no way to answer
// "when was this link killed?" later.
//
// Now: a registry file (0600, same key-file law as everything else) holding
// rows {id, hash, label, created, expires_at?, revoked_at?}. Secrets are stored
// ONLY as sha256 digests — the desk can verify a link without being able to
// mint one from its own disk. Rotation is additive (issue a new one, the old
// still works until you revoke it, so a link can be rotated while a payment is
// in flight); revocation is a tombstone, so the record outlives the power;
// expiry is enforced at check time, not at write time.
//
// The registry is read fresh on every request — revocation is hot, and a
// registry we cannot read refuses everything (absence of readable proof is
// never proof of authority).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readKeyFile, writeKeyFileAtomic } from "./keyfile.ts";

export type CapRow = {
  id: string;
  /** sha256 of the secret, base64url. The secret itself NEVER lands in this file. */
  hash: string;
  label: string;
  created: string;
  /** epoch ms; absent = no self-expiry (revocation still kills it) */
  expires_at?: number;
  /** epoch ms of revocation; present = dead, and remembers that it died */
  revoked_at?: number;
};

export type CapsFile = { caps: CapRow[] };

const digest = (secret: string) => createHash("sha256").update(secret, "utf8").digest();

/** Convention: the registry lives beside the desk's state/config file. */
export function capsPathFor(path: string): string {
  return `${path}.caps.json`;
}

function load(file: string): CapsFile | null {
  if (!existsSync(file)) return null; // absent = feature off (the CALLER decides what that means)
  const data = readKeyFile(file); // 0600-enforced read; throws on loose modes
  const caps = Array.isArray(data?.caps) ? data.caps : null;
  if (!caps) throw new Error("capability registry has no caps array");
  for (const c of caps) {
    if (typeof c?.id !== "string" || typeof c?.hash !== "string") throw new Error("capability registry row is malformed");
  }
  return { caps };
}

export function listCaps(file: string): CapRow[] {
  return load(file)?.caps ?? [];
}

/**
 * Mint a capability. The plaintext secret is returned exactly once — the
 * caller prints the link and we never persist it. ttlDays is optional; when
 * set, the link refuses itself after that moment even if nobody revokes it.
 */
export function issueCap(
  file: string,
  opts: { label?: string; ttlDays?: number } = {},
): { id: string; secret: string; expiresAt: number | null } {
  const cur = load(file) ?? { caps: [] };
  const secret = randomBytes(16).toString("base64url"); // same strength as the old portalKey
  const expiresAt = opts.ttlDays ? Date.now() + opts.ttlDays * 86_400_000 : null;
  const row: CapRow = {
    id: randomBytes(4).toString("hex"),
    hash: digest(secret).toString("base64url"),
    label: String(opts.label ?? "").slice(0, 120),
    created: new Date().toISOString(),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
  };
  cur.caps.push(row);
  writeKeyFileAtomic(file, cur); // 0600, O_NOFOLLOW, atomic — the one key-file law
  return { id: row.id, secret, expiresAt };
}

/**
 * Revoke by id. The row stays as a tombstone (revoked_at) so "was this link
 * killed, and when?" stays answerable; deleting the row would erase history
 * and let a reused id confuse the audit later. Idempotent: revoking a revoked
 * capability succeeds. Unknown id → false.
 */
export function revokeCap(file: string, id: string): boolean {
  const cur = load(file);
  if (!cur) return false;
  const row = cur.caps.find((c) => c.id === id);
  if (!row) return false;
  if (!row.revoked_at) {
    row.revoked_at = Date.now();
    writeKeyFileAtomic(file, cur);
  }
  return true;
}

/**
 * Import the pre-P1.2 static portalKey so an existing link keeps working
 * after caps turn on — until it is explicitly revoked like any other.
 * Idempotent: same secret → same row, no duplicates.
 */
export function migrateLegacyPortalKey(file: string, secret: string, label = "legacy portal key"): CapRow {
  const cur = load(file) ?? { caps: [] };
  const hash = digest(secret).toString("base64url");
  const found = cur.caps.find((c) => c.hash === hash);
  if (found) return found;
  const row: CapRow = { id: "legacy", hash, label, created: new Date().toISOString() };
  cur.caps.push(row);
  writeKeyFileAtomic(file, cur);
  return row;
}

/**
 * Verify a presented secret against the live registry (constant time per row,
 * on the digests). Fresh read every call: revocation is hot.
 * A registry that exists but cannot be read is FAIL-CLOSED: an unreadable
 * authority file proves nothing, and "prove nothing" must mean "refuse".
 */
export function checkCap(
  file: string,
  presented: string | null,
): { ok: boolean; id?: string; reason?: string } {
  if (!presented) return { ok: false, reason: "no capability presented" };
  let cur: CapsFile | null;
  try {
    cur = load(file);
  } catch (e) {
    return { ok: false, reason: `capability registry unreadable: ${(e as Error).message}` };
  }
  if (!cur) return { ok: false, reason: "no capability registry" };
  const want = digest(presented);
  const now = Date.now();
  for (const c of cur.caps) {
    if (c.revoked_at) continue;
    if (c.expires_at !== undefined && c.expires_at <= now) continue;
    const got = Buffer.from(c.hash, "base64url");
    if (got.length === want.length && timingSafeEqual(want, got)) return { ok: true, id: c.id };
  }
  return { ok: false, reason: "not issued, revoked, or expired" };
}

/** Describe rows for humans (CLI list) — digests stay in the file. */
export function describeCap(c: CapRow): string {
  const state = c.revoked_at ? `revoked ${new Date(c.revoked_at).toISOString()}`
    : c.expires_at !== undefined && c.expires_at <= Date.now() ? `expired ${new Date(c.expires_at).toISOString()}`
    : "live";
  const exp = c.expires_at !== undefined && !c.revoked_at ? ` (expires ${new Date(c.expires_at).toISOString()})` : "";
  return `${c.id}  ${state}${exp}  ${c.label || "—"}  issued ${c.created}`;
}
