// Structured, redacted audit trail (roadmap P1.3).
//
// Every money decision deserves exactly one line that survives the chat:
// when/what/why, machine-parseable, correlation-stable. The channel is
// stderr — same as every other paydlux line — and the format is a fixed
// prefix plus ONE JSON object, so `tail -f | jq` just works.
//
// Redaction is not optional here: audit lines outlive sessions, get pasted
// into tickets, and end up in log aggregators. So the module refuses to be
// the leak — any string that LOOKS like a Stellar seed, a raw hex key, or a
// bearer token gets masked whatever the caller passed. Belt AND braces:
// callers must not pass secrets, and this module makes that a non-fatal
// mistake instead of an incident.
import { randomBytes } from "node:crypto";

/** one identity for this process lifetime: every line carries it. */
export const runId = randomBytes(4).toString("hex");

// Stellar seeds: S followed by 55 base32 chars. Raw private keys: 64 hex.
// (Bearer tokens and JWTs have no safe SHAPE test — public keys and tx
// hashes are long base64 runs we MUST keep readable — so they are masked
// by FIELD NAME instead, via SECRET_KEYS below.)
const SECRET_SHAPES: Array<[RegExp, string]> = [
  [/\bS[A-Z2-7]{55}\b/g, "[REDACTED:SEED]"],
  [/\b[0-9a-fA-F]{64}\b/g, "[REDACTED:HEXKEY]"],
];
// Field NAMES that mean "do not log the value" — paymentId/ payment_url are
// public handles and must stay readable for correlation, so the list names
// credential shapes only.
const SECRET_KEYS = /(seed|secret|private|token|password|passwd|signature|authorization|api[_-]?key)/i;

export function redact(value: unknown, key = ""): unknown {
  if (typeof value !== "string") return value;
  // A 64-hex value under a tx/hash field is a PUBLIC ledger hash — the one
  // thing every ops line must keep, because it joins log to ledger. The
  // exception must be WHOLE: half-applying the masks would shred it anyway
  // (a hash containing an S-run got seed-masked from inside — found by
  // audit-check on the very first run).
  if (/^(tx_?hash|hash|tx)$/i.test(key) && /^[0-9a-fA-F]{64}$/.test(value)) return value;
  let v = value;
  for (const [re, rep] of SECRET_SHAPES) v = v.replace(re, rep);
  return v;
}

export type AuditFields = Record<string, string | number | boolean | null | undefined>;

/**
 * One audit line. `ev` is the event name (dot-separated, stable contract:
 * buy.attempt, buy.refused, buy.parked, buy.settled, alert.*, stop.active).
 * `corr` is the correlation id — pass the idempotency key for anything a
 * payment touches, so one purchase is one grep across every log.
 */
export function audit(ev: string, fields: AuditFields & { corr?: string } = {}): void {
  const out: Record<string, unknown> = { ts: new Date().toISOString(), run: runId, ev };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    out[k] = SECRET_KEYS.test(k) && v !== null ? "[REDACTED:FIELD]" : redact(v, k);
  }
  console.error(`paydlux audit ${JSON.stringify(out)}`);
}

/** a logger pre-bound to one correlation id (the idempotency key of a buy). */
export function auditFor(corr: string) {
  return (ev: string, fields: AuditFields = {}) => audit(ev, { ...fields, corr });
}
