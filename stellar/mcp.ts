#!/usr/bin/env node
// Paydlux as an MCP server: the tools an agent calls when it wants to buy
// something and a human has to approve the money.
//
//   npx -y @paydlux/agent mcp --file paydlux-mainnet.json
//   npx -y @paydlux/agent mcp --demo    # look around: throwaway TESTNET vault; escrow loop runnable, payments hidden
//
// This is the BUYER side of the protocol, and it is deliberately narrow. The
// only signing key this process ever loads is the agent key: one of two signers
// on the vault, weight 1 against a release threshold of 2. It can ask, and it
// can execute a mandate a human already signed. It cannot release money on its
// own, and there is no flag here that accepts a principal or approver key at
// all. The guardrail is the ledger, so this server does not have to be trusted.
//
// Why the tool set looks like this: an agent's failure mode is not malice, it
// is confidence. It will retry a refused payment forever, and it will spend a
// budget it believes is free. So the read-only tools come first — what the
// human allowed, what is already spent according to the ledger, whether a
// specific payment would pass — and the one tool that moves anything returns
// the handle and the human's link rather than pretending the answer is in.
import { existsSync, readFileSync, statSync, realpathSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { buildFixtureVault } from "./ci-fixture.ts";
import { Asset, Horizon, Keypair } from "@stellar/stellar-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { StellarVault, assetMatches, parseToken, verifyVaultShape, type Network } from "./vault.ts";
import { PaydluxAgent, classifyStatusRecord, type PayResponse } from "./agent.ts";
import { guardedFetch } from "./net-guard.ts";
import { PolicyEngine, ReservationBook, type Policy } from "./policy.ts";
import { PaymentStore, IdempotencyConflict, deriveIdemKey, reconcileStore } from "./payment-store.ts";
import { audit, auditFor } from "./audit.ts";
import { stopActive } from "./stop.ts";
import { createEscrow, readEscrow, escrowOutcome, pendingEscrows, refundEscrow, prepareEscrowRelease } from "./escrow.ts";

const HOME = "https://paydlux.com";

// ------------------------------------------------------------------ config

type Cfg = {
  path: string;
  network: Network;
  vault: string;
  token: { code: string; issuer?: string };
  payee?: string;
  policy: Partial<Policy>;
  /** the only secret this process holds. One of two vault signers. */
  agentSeed: string;
  /** true only when --demo GENERATED the fixture vault for this process;
   *  opens the TESTNET escrow tools (rehearsal money, never real value). */
  demoEscrow?: boolean;
  principalPub: string;
  approverPub?: string;
  agentPub: string;
  readOnly: boolean;
  /** P0.5: what the vault MUST look like on-chain. Declared by the file
   *  (`vault_shape`), verified against the chain at boot. Defaults are the
   *  canonical Paydlux mainnet vault: seed weight 0, every operation needs
   *  2-of-N, at most 3 named co-signers. */
  shape: { masterWeight: number; thresholds: { low: number; med: number; high: number }; maxSigners: number };
  /** true when the file held no human seeds at all (written by agent-config) */
  agentOnly?: boolean;
  /** P1.3: emergency-stop file. If it exists at purchase time, nothing buys.
   *  Resolved in start() (config `stop_file`, PAYDLUX_STOP_FILE, else
   *  alongside the state DB / config file) so it is independent of policy. */
  stopFile?: string;
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function pub(seed: string): string { return Keypair.fromSecret(seed).publicKey(); }

/**
 * Load the vault file and keep only what the buyer role needs.
 *
 * The file may also hold the principal and approver seeds — the human's half
 * of the vault. PDX-03 (Dec 2026 audit): reading those seeds into this process
 * at all is weaker isolation than the README claims, even if they are only
 * converted to public keys. The fix has two parts:
 *
 *   1. If the file carries `pubkeys` (written by `paydlux agent-config`), this
 *      loader reads ONLY the agent seed and those public keys — the human
 *      seeds are not in that file to be read. This is the supported shape.
 *   2. A legacy vault file with raw seeds is refused in buy mode (read-only
 *      may use it; --allow-legacy-vault overrides, loudly). See start().
 */
function load(path: string): Cfg {
  if (!existsSync(path)) {
    throw new Error(`no vault file at ${path}. Point --file at a paydlux-*.json created by \`paydlux setup\`.`);
  }
  // Same stance as the CLI: a key file other users can read is not a key file.
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(`${path} is readable by others (${mode.toString(8)}). Run: chmod 600 ${path}`);
  }
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const keys = raw.keys ?? {};
  const pubs = raw.pubkeys ?? {};
  if (!keys.agent && !pubs.agent) throw new Error(`${path} has no keys.agent — this server buys on the agent key's behalf`);
  if (!pubs.principal && !keys.principal) throw new Error(`${path} has no keys.principal (or pubkeys.principal) — it is not a Paydlux vault file`);
  if (!raw.vault) throw new Error(`${path} has no vault address`);
  const agentOnly = !keys.principal; // the agent-config shape: no human seeds in this file at all

  return {
    path,
    network: (raw.network === "public" ? "public" : "testnet") as Network,
    vault: String(raw.vault),
    token: { code: String(raw.token?.code ?? "XLM"), issuer: raw.token?.issuer },
    payee: raw.payee?.address,
    policy: raw.policy ?? {},
    agentSeed: String(keys.agent),
    principalPub: String(pubs.principal ?? pub(String(keys.principal))),
    approverPub: pubs.approver ? String(pubs.approver) : keys.approver ? pub(String(keys.approver)) : undefined,
    agentPub: String(pubs.agent ?? pub(String(keys.agent))),
    readOnly: flag("read-only"),
    stopFile: raw.stop_file ? String(raw.stop_file) : (process.env.PAYDLUX_STOP_FILE || undefined),
    agentOnly,
    shape: {
      masterWeight: (raw.vault_shape?.masterWeight ?? 0),
      thresholds: {
        low: (raw.vault_shape?.thresholds?.low ?? 2),
        med: (raw.vault_shape?.thresholds?.med ?? 2),
        high: (raw.vault_shape?.thresholds?.high ?? 2),
      },
      maxSigners: (raw.vault_shape?.maxSigners ?? 3),
    },
  };
}

// ----------------------------------------------------------------- helpers

let vaultHandle: StellarVault | undefined;
async function vault(cfg: Cfg): Promise<StellarVault> {
  if (vaultHandle) return vaultHandle;
  vaultHandle = await StellarVault.load(
    cfg.vault, cfg.token.code, cfg.token.issuer,
    { principal: cfg.principalPub, approver: cfg.approverPub, agent: cfg.agentPub } as any,
    cfg.network,
  );
  if (cfg.token.code === "USDC") vaultHandle.useUsdc();
  return vaultHandle;
}

/**
 * What left this vault today, straight from the ledger, for every payee.
 *
 * StellarVault.paidToday() answers for one payee. An agent asking "how much of
 * my budget is left" means the total, and the in-RAM PolicyEngine counter resets
 * on restart — a budget that reads as unspent after a restart is worse than no
 * budget, so the honest number comes from Horizon. assetMatches is the same
 * single comparison the rest of the codebase uses, so a native-XLM vault is not
 * blind to its own money here.
 *
 * FAILS CLOSED (PDX-06): the old version stopped at 10 pages of 200 and called
 * whatever it had seen "today's total" — an account with more traffic that day
 * looked under-budget. Now: if the scan cannot reach the start of the day, it
 * throws, and every tool that reports a budget refuses to answer rather than
 * undercount. A wrong number that reads safe is worse than no number.
 */
/**
 * What left one Stellar ACCOUNT today, straight from the ledger.
 *
 * StellarVault.paidToday() answers for one payee. An agent asking "how much of
 * my budget is left" means the total, and the in-RAM PolicyEngine counter resets
 * on restart — a budget that reads as unspent after a restart is worse than no
 * budget, so the honest number comes from Horizon. assetMatches is the same
 * single comparison the rest of the codebase uses, so a native-XLM vault is not
 * blind to its own money here.
 *
 * FAILS CLOSED (PDX-06): the old version stopped at 10 pages of 200 and called
 * whatever it had seen "today's total" — an account with more traffic that day
 * looked under-budget. Now: if the scan cannot reach the start of the day, it
 * throws, and every tool that reports a budget refuses to answer rather than
 * undercount. A wrong number that reads safe is worse than no number.
 *
 * GENERALISED (PDX-11, round-3 audit): escrow purchases are funded by the
 * BUYER account (PAYDLUX_BUYER_SECRET), not the vault — counting only the
 * vault's payments let a buyer drain the daily budget through escrow without
 * the budget ever moving. So the accounting is per-account, the buyer account
 * is counted alongside the vault, and `includeEscrowCreates` adds the
 * create_claimable_balance operations: money INTO an escrow lock is money
 * that left the funder's spending power the moment the balance was created,
 * whether or not anyone ever claims it.
 */
/**
 * Canonical form of a record's asset: "native" | "CODE:issuer" | "" | null.
 * "" = a shape Horizon emitted we can reclassify only weakly; null = a shape
 * we cannot classify at all (e.g. Soroban contract assets). Callers that
 * spend money treat unknown as COUNTED — an asset we cannot name must never
 * read as free. (P0.3; shapes from captured records in stellar/cap_*.json.)
 */
export function canonAsset(rec: any): string | null {
  if (typeof rec.asset === "string") return rec.asset === "native" ? "native" : rec.asset; // payments-feed style
  const t: string = rec.asset_type ?? "";
  if (t === "native") return "native";
  const code = rec.asset_code, iss = rec.asset_issuer;
  if ((t === "credit_alphanum4" || t === "credit_alphanum12" || t === "asset_type_credit_alphanum4" || t === "asset_type_credit_alphanum12") && code && iss)
    return `${code}:${iss}`;
  return null;
}
export function tokenCanon(token: Asset): string {
  return token.getAssetType() === "native" ? "native" : `${token.getCode()}:${token.getIssuer()}`;
}
/** true when the record's asset is (or might be) our token — unknown counts. */
export function assetMayMatch(token: Asset, rec: any): boolean {
  const c = canonAsset(rec);
  return c === null || c === "" || c === tokenCanon(token);
}
/** the SOURCE (given) asset of a path payment, canon'd under the same rule */
function srcAssetMayMatch(token: Asset, rec: any): boolean {
  const proxy = { asset_type: rec.source_asset_type, asset_code: rec.source_asset_code, asset_issuer: rec.source_asset_issuer, asset: rec.source_asset };
  return assetMayMatch(token, proxy);
}

export async function spentTodayFor(
  network: Network,
  address: string,
  token: Asset,
  opts: { includeEscrowCreates?: boolean; fetchFn?: typeof fetch } = {},
): Promise<{ total: number; byPayee: Record<string, number> }> {
  const f = opts.fetchFn ?? fetch;
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  const byPayee: Record<string, number> = {};
  let total = 0;
  let cursor: string | undefined;
  const base = network === "public" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
  const MAX_PAGES = 30; // 6,000 records — 3x the old ceiling, and now an honest one
  const overflow = (what: string) => new Error(
    `ledger ${what} history exceeded ${MAX_PAGES * 200} records today without reaching the start of the day — ` +
    `today's spending cannot be verified, so the budget check refuses to answer (fail closed). ` +
    "If this account genuinely moves that many records, say so and raise the limit deliberately.");
  let reachedStart = false;
  for (let page = 0; page < MAX_PAGES && !reachedStart; page++) {
    const url = `${base}/accounts/${address}/payments?order=desc&limit=200${cursor ? `&cursor=${cursor}` : ""}`;
    const res = await f(url);
    if (!res.ok) throw new Error(`ledger payments query failed: ${res.status}`);
    const recs: any[] = (await res.json())?._embedded?.records ?? [];
    if (!recs.length) { reachedStart = true; break; } // the account's whole history — nothing older to see
    for (const e of recs) {
      if (new Date(e.created_at).getTime() < start.getTime()) { reachedStart = true; break; }
      // Only `payment` records have from/to (verified against live Horizon).
      // Claims are `claim_claimable_balance` — money ARRIVING, never subtracted
      // here: a refund of a lock we already counted keeps counting as spent.
      // Conservative on purpose (over-count only tightens the budget).
      if (e.from !== address) continue;      // money leaving THIS account only
      if (e.type === "payment") {
        if (!assetMatches(token, e)) continue; // the vault's own token, incl. XLM
        total += Number(e.amount);
        byPayee[e.to] = (byPayee[e.to] ?? 0) + Number(e.amount);
        continue;
      }
      // P0.3: a path payment leaving this account is a SPEND too — what we
      // GAVE is `source_amount` in the `source_asset_*` fields (captured from
      // mainnet: cap_path_payment*.json; the `amount`/`asset` fields describe
      // what the DESTINATION received, a different asset, and must not be
      // counted here). Unknown source asset → counted; a provably-different
      // one → not ours to count.
      if (e.type === "path_payment_strict_send" || e.type === "path_payment_strict_receive") {
        if (!srcAssetMayMatch(token, e)) continue;
        const gave = Number(e.source_amount ?? e.amount);
        total += gave;
        byPayee[e.to] = (byPayee[e.to] ?? 0) + gave;
      }
    }
    cursor = recs[recs.length - 1].paging_token;
  }
  if (!reachedStart) throw overflow("payments");

  // Escrow locks: create_claimable_balance operations funded by this account.
  if (opts.includeEscrowCreates) {
    let escrow = 0;
    let cur: string | undefined;
    reachedStart = false;
    for (let page = 0; page < MAX_PAGES && !reachedStart; page++) {
      const url = `${base}/accounts/${address}/operations?order=desc&limit=200${cur ? `&cursor=${cur}` : ""}`;
      const res = await f(url);
      if (!res.ok) throw new Error(`ledger operations query failed: ${res.status}`);
      const recs: any[] = (await res.json())?._embedded?.records ?? [];
      if (!recs.length) { reachedStart = true; break; }
      for (const o of recs) {
        if (new Date(o.created_at).getTime() < start.getTime()) { reachedStart = true; break; }
        // PDX-18 (round-4 audit): the REAL Horizon operation is
        // `create_claimable_balance`, funder in `source_account`, amount in a
        // TOP-LEVEL `amount` field — not `claimable_balance_created` / `from` /
        // summed claimants (claimants carry destination+predicate only).
        // Pinned against a live capture in spend-account-check.
        // Horizon gives the balance's asset canonically ("native" or "CODE:issuer").
        // If we cannot classify it, COUNT it: an unknown-asset lock must never
        // read as free money. (Over-counting only ever tightens the budget.)
        if (o.type === "create_claimable_balance" && o.source_account === address) {
          if (assetMayMatch(token, o)) escrow += Number(o.amount);
          continue;
        }
        // P0.3: clawback — the ASSET ISSUER takes balance back from us. It is
        // not our agent spending, but it is our token leaving, and an
        // uncounted disappearance loosens the budget against the money that
        // actually remains. Counted (captured on testnet: cap_clawback_testnet.json).
        if (o.type === "clawback" && o.from === address) {
          if (assetMayMatch(token, o)) escrow += Number(o.amount);
          continue;
        }
        // P0.3: account_merge. The protocol refuses to merge an account whose
        // trustlines hold a non-zero balance, so a token budget cannot be
        // merged away — captured record (cap_account_merge.json) contributes
        // zero. For a NATIVE budget though, a merge sweeps every remaining
        // stroop and the record carries no amount to count: unverifiable
        // native spend → refuse the budget answer (fail closed).
        if (o.type === "account_merge" && o.source_account === address && token.getAssetType() === "native")
          throw new Error(`account ${address} was merged today — its native balance left with no countable record, so the budget cannot be verified (fail closed)`);
      }
      cur = recs[recs.length - 1].paging_token;
    }
    if (!reachedStart) throw overflow("escrow-creation operations");
    total += escrow;
  }
  return { total, byPayee };
}

/** Vault-scoped wrapper kept for the read-only tools. */
export async function spentTodayAll(v: StellarVault): Promise<{ total: number; byPayee: Record<string, number> }> {
  return spentTodayFor(v.network, v.address, v.token, { includeEscrowCreates: true });
}

/**
 * PDX-12 round-4, pure and testable: does a buy response still need its budget
 * reservation? A settled payment (ok + tx) and a PARKED approval (ok:false but
 * a handle/statusUrl came back) both keep the money reserved — only a hard
 * failure gives the budget back immediately.
 */
export function keepReservation(res: { ok: boolean; tx?: unknown; handle?: string; statusUrl?: string }): boolean {
  // Round-6 (auditor P0-2): a SUCCESS without a tx proves nothing the ledger
  // hasn't disproved — the durable side records it UNKNOWN and holds; the
  // in-memory book must agree or the two books disagree exactly when it
  // matters (the purchase path checks the book). Only a hard failure
  // (!ok, no handle — nothing pending anywhere) hands the budget straight
  // back. The ledger confirms settlements; nothing on this surface forgives them.
  if (res.ok) return true;
  return !!(res.handle || res.statusUrl);
}

async function recentPayments(v: StellarVault, limit: number) {
  const base = v.network === "public" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
  const res = await fetch(`${base}/accounts/${v.address}/payments?order=desc&limit=${Math.min(limit, 50)}`);
  if (!res.ok) throw new Error(`ledger payments query failed: ${res.status}`);
  return ((await res.json())?._embedded?.records ?? []).map((e: any) => ({
    at: e.created_at, type: e.type, from: e.from, to: e.to,
    amount: e.amount, asset: e.asset_type === "native" ? "XLM" : `${e.asset_code}:${String(e.asset_issuer).slice(0, 6)}…`,
    transaction: e.transaction_hash,
  }));
}

/**
 * Last line of defence on output. A Stellar secret seed is an S-prefixed
 * 56-character base32 string; nothing this server returns has any business
 * containing one, so if one ever reaches a tool result it is replaced before it
 * reaches a model's context — and a model's context is a place secrets leak
 * from, usually by being summarised into a public answer.
 */
function redact(s: string): string {
  return s.replace(/S[A-Z2-7]{55}/g, "[redacted: a secret seed reached an MCP tool result — report this]");
}

function text(obj: unknown) {
  return { content: [{ type: "text" as const, text: redact(JSON.stringify(obj, null, 2)) }] };
}
function fail(reason: string, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text: redact(JSON.stringify({ ok: false, reason, ...extra }, null, 2)) }] };
}

/** Sellers answer with the payload an agent asked for; keep tool results small. */
function clip(data: unknown, max = 4000): unknown {
  if (typeof data !== "string") return data;
  return data.length > max ? `${data.slice(0, max)}… [+${data.length - max} chars]` : data;
}

// ------------------------------------------------------------------ server

function version(): string {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "0.0.0";
  } catch { return "0.0.0"; }
}

export function buildServer(cfg: Cfg): McpServer {
  const policy = new PolicyEngine(cfg.policy);
  // In-flight budget reservations (PDX-12) and the exact status URLs that
  // paydlux_buy issued (PDX-14). Both live for this server process —
  // one MCP server per vault is the deployment shape; two processes on one
  // vault would each need their own shared store, and the docs say so.
  const book = new ReservationBook();
  // PDX-14 round-4: an ORIGIN is not a grant — a caller that buys anything from
  // a public origin could then read any OTHER path on it. What may be polled
  // next is exactly (handle -> status_url) as issued by a buy, nothing else.
  const issuedStatus = new Map<string, string>(); // handle -> exact status_url
  const rememberStatus = (handle: string | undefined | null, statusUrl: string | undefined | null) => {
    if (!statusUrl) return;
    issuedStatus.set(handle ?? "", statusUrl);
    if (issuedStatus.size > 500) { // memory cap, not security: evict oldest
      const oldest = issuedStatus.keys().next().value;
      if (oldest !== undefined) issuedStatus.delete(oldest);
    }
  };
  // P0.1 — durable payment state and idempotency. The book above is fast
  // in-process arithmetic; this store is the truth a restart must not erase
  // (PDLX-INV-13). Opt-in via PAYDLUX_STATE_DB; when configured and it cannot
  // open, the server REFUSES to start buy-capable — being asked for durable
  // state and silently downgrading to RAM is exactly the failure class this
  // whole roadmap exists to end. On open, parked holds and their exact
  // status URLs are re-seeded: restart no longer loses a pending approval,
  // and polling a handle still works after the reboot.
  let store: PaymentStore | null = null;
  const storePath = process.env.PAYDLUX_STATE_DB;
  if (storePath && !cfg.readOnly) {
    try { store = new PaymentStore(storePath, { network: cfg.network as "public" | "testnet" }); }
    catch (e) { console.error(`paydlux mcp: PAYDLUX_STATE_DB=${storePath} refused to open — ${(e as Error).message}`); process.exit(1); }
    let reseeded = 0;
    for (const p of store.recoverOpen()) {
      // Round-6: recovery transcribes the dead process's ledger of holds —
      // with THEIR deadlines. Parked holds carry no expiry (Infinity, the
      // human's clock); held and decided rows keep the time still left.
      const exp = p.state === "parked" || p.expiresAt === null || p.expiresAt === undefined ? Infinity : p.expiresAt;
      book.reseed(p.account, p.amount, exp, p.handle ?? undefined);
      if (p.handle) rememberStatus(p.handle, p.statusUrl);
      reseeded++;
    }
    if (reseeded) console.error(`paydlux mcp: recovered ${reseeded} open payment(s) from ${storePath}; their budget stays held until decided.`);
    // P0.3/P1.3: ask the LEDGER about every submitted/unknown payment at boot
    // and hourly after — proof settles holds; silence never releases them.
    // P1.3: a failed ledger scan is an ALERT, not a shrug — holds stand
    // (correct) but ops must know the proof machine stopped looking.
    const reconAlert = (why: string) => { console.error(`paydlux mcp: ALERT — ledger reconciliation failed: ${why}`); audit("alert.reconcile_failed", { why: why.slice(0, 120) }); };
    void reconcileStore(store, cfg.network as "public" | "testnet").then((s) => {
      if (s.length) console.error(`paydlux mcp: reconciled ${s.length} payment(s) against the ledger.`);
    }).catch((e) => reconAlert((e as Error).message));
    const timer = setInterval(() => { void reconcileStore(store!, cfg.network as "public" | "testnet").catch((e) => reconAlert((e as Error).message)); }, 3_600_000);
    timer.unref?.();
    // P1.3: stale-approval alerts. A parked payment older than a day means
    // either the human never saw it or forgot it — both are worth saying,
    // once per payment, not every hour.
    const staleWarned = new Set<string>();
    const alerter = setInterval(() => {
      for (const p of store!.agedParked(24 * 3_600_000)) {
        if (staleWarned.has(p.id)) continue;
        staleWarned.add(p.id);
        console.error(`paydlux mcp: ALERT — approval ${p.handle} has been parked for over 24h (payment ${p.id}); its budget hold is still live.`);
        audit("alert.parked_stale", { corr: p.id, age_h: Math.round((Date.now() - p.updated_at) / 3_600_000) });
      }
    }, 3_600_000);
    alerter.unref?.();
  } else if (!cfg.readOnly) {
    // P1 (audit round-2): buy mode without durable state is refused, not
    // warned. A restart that silently erases live reservations lets the
    // budget re-admit money that is already committed — the exact failure
    // the store exists to prevent, dressed up as a log line. Reading,
    // reporting and the desk stay available; buying needs durable state.
    if (process.env.PAYDLUX_INSECURE_STATE !== "1") {
      console.error(`paydlux mcp: REFUSING to expose buy tools without PAYDLUX_STATE_DB — reservations that die with the process are not reservations. Set PAYDLUX_STATE_DB=<path> (see docs/DEPLOYMENT.md), or PAYDLUX_INSECURE_STATE=1 for a deliberate, RAM-only exception.`);
      process.exit(1);
    }
    console.error(`paydlux mcp: ALERT — PAYDLUX_INSECURE_STATE=1: reservations and approvals live only in RAM; a restart drops them (roadmap P0.1). This is the explicit opt-out, not the supported mode.`);
  }
  const server = new McpServer(
    {
      name: "paydlux",
      version: version(),
      title: "Paydlux — spend-limited payments for AI agents",
      description:
        "Pays a 402-gated seller out of a 2-of-2 Stellar vault an agent cannot drain: the human's " +
        "spending mandate is itself a ledger signer, so the ceiling survives a compromised agent. " +
        "Read the rules, dry-run the payment, buy, then poll for the human's approval.",
      websiteUrl: HOME,
    },
    {
      instructions: [
        "Paydlux is spend-limited payments for AI agents. The money sits in a 2-of-2",
        "Stellar vault; the agent key is one signer, a human is the other, so an agent",
        "cannot release funds alone. Read paydlux_payment_rules before buying, check",
        "paydlux_check_payment for the specific amount, then paydlux_buy. If a buy",
        "returns needs_approval, tell the human and poll paydlux_payment_status — do not",
        "retry the purchase, and do not open the desk link yourself. For deals without",
        "a 402 endpoint, paydlux_escrow_create locks the buyer's money to an order id;",
        "paydlux_pending_escrows lists them, paydlux_escrow_release prepares the vault's",
        "claim after the timer (a human co-signs — that is the product), and",
        `paydlux_escrow_refund gives the buyer their money back before it. ${HOME}`,
      ].join("\n"),
    },
  );

  // ---------------------------------------------------------------- reading

  server.registerTool("paydlux_status", {
    title: "Paydlux vault status",
    description: "Which vault this agent spends from: network, token, live balance, the XLM rent that keeps the account alive, who can sign, and how many spending mandates are live. Read-only.",
  }, async () => {
    const v = await vault(cfg);
    const signers = await v.signerSummary();
    const acc: any = await v.horizon.loadAccount(v.address);
    const xlm = acc.balances.find((b: any) => b.asset_type === "native")?.balance ?? "0";
    const min = ((2 + (acc.subentry_count ?? 0)) * 0.5).toFixed(1);
    return text({
      ok: true,
      network: cfg.network === "public" ? "mainnet (real money)" : "testnet",
      vault: v.address,
      token: cfg.token.code,
      balance: await v.balance(),
      xlm_rent: { have: xlm, need: min, short: Number(xlm) < Number(min) },
      thresholds: signers.thresholds,
      signers: signers.signers.map((s: any) => ({ weight: s.weight, kind: s.type })),
      live_mandates: signers.signers.filter((s: any) => s.type === "preauth-mandate").length,
      agent_key: cfg.agentPub,
      explorer: `https://stellar.expert/explorer/${cfg.network === "public" ? "account" : "testnet/account"}/${v.address}`,
      about: HOME,
    });
  });

  server.registerTool("paydlux_payment_rules", {
    title: "What the human allowed",
    description: "The spending mandate as the human set it: per-payment ceiling, daily budget, seller allow/deny lists, category ceilings — plus what has actually been spent today according to the ledger, not this process's memory. Call this before buying.",
  }, async () => {
    const v = await vault(cfg);
    const spent = await spentTodayAll(v);
    const p = policy.policy;
    return text({
      ok: true,
      token: cfg.token.code,
      max_per_payment: p.maxPerPayment,
      daily_budget: p.dailyBudget,
      spent_today_ledger: Number(spent.total.toFixed(4)),
      budget_left_today: Number((Number(p.dailyBudget ?? 0) - spent.total).toFixed(4)),
      paid_to: spent.byPayee,
      allowlist: p.allowlist?.length ? p.allowlist : "(any seller)",
      denylist: p.denylist ?? [],
      categories: p.categories ?? {},
      payee_categories: p.payeeCategory ?? {},
      max_live_mandates: p.maxLiveMandates,
      note: "The ceiling is enforced on the ledger, not here. Refusing you early only saves you a failed transaction.",
    });
  });

  server.registerTool("paydlux_check_payment", {
    title: "Would this payment be allowed?",
    description: "Dry-run one payment against the mandate: amount, seller, and anything already approved and waiting. Answers ok plus the headroom left, or which rule it breaks (max_per_payment, daily_budget, allowlist, denylist, category ceiling). No money moves.",
    inputSchema: {
      amount: z.number().positive().describe(`How much to pay, in the vault's token (${cfg.token.code})`),
      payee: z.string().optional().describe("Seller account id (G…, 56 chars). Defaults to the vault's configured payee."),
      committed: z.number().min(0).optional().describe("Amount already approved and still waiting on a signature, so the ceiling counts promises as well as payments"),
    },
  }, async ({ amount, payee, committed }) => {
    const to = payee ?? cfg.payee;
    if (!to) return fail("no payee: pass payee, or set payee.address in the vault file");
    const v = await vault(cfg);
    const spent = await spentTodayAll(v);
    // Seed the engine's day counter from the ledger before asking it anything.
    // Its own counter starts empty in every fresh process, so an unseeded check
    // would cheerfully approve a payment that blows a budget already spent —
    // and a restart would reset the ceiling the mandate advertises.
    policy.seedFromLedger(spent.total);
    const verdict = policy.check({ amount, payee: to, committed });
    return text({
      ok: verdict.ok,
      amount, payee: to, token: cfg.token.code,
      rule: verdict.ok ? undefined : (verdict as any).rule,
      why: verdict.ok ? undefined : (verdict as any).detail,
      spent_today_ledger: Number(spent.total.toFixed(4)),
      daily_budget: policy.policy?.dailyBudget,
      max_per_payment: policy.policy?.maxPerPayment,
    });
  });

  server.registerTool("paydlux_recent_payments", {
    title: "Recent payments from the vault",
    description: "The last payments in or out of the vault, straight from the Stellar ledger, with transaction hashes an explorer can verify. Read-only proof of what actually happened.",
    inputSchema: { limit: z.number().int().min(1).max(50).optional().describe("How many records, default 10") },
  }, async ({ limit }) => text({ ok: true, payments: await recentPayments(await vault(cfg), limit ?? 10) }));

  server.registerTool("paydlux_escrow_status", {
    title: "Escrow state",
    description: "Look up a locked escrow by claimable-balance id: amount, when the seller can claim it, and until when the buyer can still take it back without the seller. Also reports who claimed it if it is already settled.",
    inputSchema: { balance_id: z.string().describe("The escrow's claimable balance id (starts with B…)") },
  }, async ({ balance_id }) => {
    const e = await readEscrow(cfg.network, balance_id);
    const outcome = await escrowOutcome(cfg.network, balance_id);
    if (!e) return text({ ok: true, escrow: null, outcome, note: "no live escrow with that id — it was claimed, refunded, or never existed" });
    const now = Math.floor(Date.now() / 1000);
    return text({
      ok: true,
      // One timer, two meanings: before releaseAt the buyer can take the money
      // back alone, after it the seller can claim it alone. There is no separate
      // refund deadline on the ledger, so do not invent one here.
      escrow: {
        balance_id: e.balanceId, amount: e.amount, asset: e.asset,
        buyer: e.buyer, vault: e.vault, release_at: e.releaseAt,
        lock_tx: e.txHash, memo: e.memo, claimed: e.claimed,
      },
      buyer_can_refund: !e.claimed && now < e.releaseAt,
      seconds_until_seller_can_claim: Math.max(0, e.releaseAt - now),
      outcome,
    });
  });

  server.registerTool("paydlux_pending_escrows", {
    title: "Escrows this vault is part of",
    description: "Every live escrow the vault is a claimant on, oldest release first, with each one's refund window. Read-only.",
  }, async () => {
    const list = await pendingEscrows(cfg.network, cfg.vault);
    const now = Math.floor(Date.now() / 1000);
    return text({
      ok: true, count: list.length,
      escrows: list.map((e) => ({
        balance_id: e.balanceId, amount: e.amount, asset: e.asset, buyer: e.buyer,
        release_at: e.releaseAt, buyer_can_refund: !e.claimed && now < e.releaseAt,
      })),
    });
  });

  // ---------------------------------------------------------------- buying

  if (!cfg.readOnly) {
    server.registerTool("paydlux_buy", {
      title: "Buy from a 402-gated seller",
      description: "GET (or POST to) a URL that prices itself with HTTP 402. This tool can move money: it parks an approval request for the human, and with a buyer key configured it can lock funds in escrow — it is deliberately annotated destructive. The vault's spending policy is enforced INSIDE this call against the seller's stated price, so calling paydlux_check_payment first is courtesy, not the guardrail. If the seller runs in approval mode the request is parked for a human: the result carries `handle`, `status_url` and the human's `desk` link — report those to the human and poll paydlux_payment_status. Do NOT retry the buy: a second request creates a second approval. A seller demanding a pre-authorised mandate is refused here, because creating that mandate needs the human's keys, which this server does not hold.",
      inputSchema: {
        url: z.string().url().describe("The paid resource, e.g. https://seller.example.com/api/data"),
        body: z.string().optional().describe("Request body; sends POST instead of GET"),
        purchase_key: z.string().optional().describe("Idempotency key. Retry with the SAME key after a lost response and the original purchase is returned, never a second one. Without a key the identity is derived from url+body+vault, so identical retries are already caught; give each genuinely new purchase its own key."),
      },
      // A payment is a financial action: it is not reversible and, on escrow
      // routes with a buyer key configured, it locks real money. It was
      // annotated destructiveHint: false until the Dec 2026 audit called that
      // out (PDX-09) — clients route on these hints.
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }, async ({ url, body, purchase_key }) => {
      audit("buy.attempt", { corr: purchase_key ?? deriveIdemKey(url, body, cfg.payee ?? ""), url: url.slice(0, 200) });
      // P1.3: the stop gates the ATTEMPT — a stopped server does not even
      // knock on the seller's door. (authorize() gates it again at the
      // signing boundary; two gates, because one can be forgotten.)
      {
        const st0 = stopActive(cfg.stopFile);
        if (st0) { audit("stop.active", { at: "buy" }); return text({ ok: false, reason: `emergency_stop: ${st0.reason}` }); }
      }
      // PDX-11/12 (round-3 audit), enforced INSIDE the buying call:
      //  - The daily budget must cover BOTH funding accounts: vault payments
      //    AND escrow locks created from the buyer account (PAYDLUX_BUYER_SECRET).
      //  - Between reading the ledger and signing, the money is not yet visible
      //    on it; two simultaneous buys would both pass the same budget read.
      //    A ReservationBook books the amount the moment the check passes —
      //    tryReserve is synchronous, so 100 concurrent buys queue like a mutex.
      //  - Seller status origins are recorded here so paydlux_payment_status
      //    only ever visits URLs this flow actually issued (PDX-14).
      let held: string | null = null;
      const dctxRef: { v: { paymentId: string; reservationId: string } | null } = { v: null }; // durable store row (P0.1)
      const agent = new PaydluxAgent({
        agentKey: cfg.agentSeed,
        network: cfg.network,
        // The agent must not sit inside one MCP call waiting for a person.
        approvalTimeoutMs: 5_000, pollMs: 2_000,
        // PDX-04: the mandate was the ledger's; the check tool's verdict was
        // advisory. Now the execution path runs it itself, against the price
        // in the seller's 402 — an agent that skips paydlux_check_payment
        // gets the same ceiling, not a wider one.
        // PDX-01: escrow terms (amount, vault, asset, release window) get
        // the same treatment, from the buyer's own policy.
        escrowPolicy: {
          // Merged policy, not the raw file: cfg.policy.maxPerPayment can be
          // absent (the user's vault file doesn't have to spell out defaults),
          // and an absent ceiling here would silently mean "no ceiling".
          maxAmount: cfg.policy.escrow?.maxAmount ?? policy.policy.maxPerPayment,
          allowedVaults: cfg.policy.escrow?.allowedVaults ?? (cfg.policy.allowlist?.length ? cfg.policy.allowlist : undefined),
          allowedAssets: cfg.policy.escrow?.allowedAssets,
          minReleaseSeconds: cfg.policy.escrow?.minReleaseSeconds,
          maxReleaseSeconds: cfg.policy.escrow?.maxReleaseSeconds,
        },
        authorize: async (t) => {
          if (t.amount == null || Number.isNaN(t.amount)) return null; // nothing to price-check
          const say = (why: string) => { if (dctxRef.v) auditFor(dctxRef.v.paymentId)("buy.refused", { rule: why.slice(0, 40), amount: t.amount }); return why; };
          // P1.3: the emergency stop is checked HERE, at the money boundary,
          // on EVERY buy — not at boot. Touch the file mid-session and the
          // next authorize refuses; remove it and buys resume. No restart.
          const st = stopActive(cfg.stopFile);
          if (st) { audit("stop.active", { at: "authorize", amount: t.amount }); return `emergency_stop: ${st.reason}`; }
          const to = t.vault ?? cfg.payee;
          if (!to) return say("the seller named no paying account and no default payee is configured");
          const v = await vault(cfg);
          const spent = await spentTodayFor(cfg.network, v.address, v.token, { includeEscrowCreates: true });
          // The buyer account funds escrow independently of the vault (the
          // PAYDLUX_BUYER_SECRET out-of-band key). Its payments AND its escrow
          // creations count against this vault's budget — otherwise escrow
          // purchases simply never appear in the budget's ledger (PDX-11).
          let buyerSpent = 0;
          const buyerSecret = process.env.PAYDLUX_BUYER_SECRET;
          if (buyerSecret) {
            try {
              const buyerAddr = Keypair.fromSecret(buyerSecret).publicKey();
              if (buyerAddr !== v.address)
                buyerSpent = (await spentTodayFor(cfg.network, buyerAddr, v.token, { includeEscrowCreates: true })).total;
            } catch { /* unparseable buyer key: the agent's own path will report it */ }
          }
          policy.seedFromLedger(spent.total + buyerSpent);
          const verdict = policy.check({ amount: t.amount, payee: to });
          if (!verdict.ok) return say(`${(verdict as any).rule}: ${(verdict as any).detail}`);
          // PDX-12: the ledger check above only sees CONFIRMED money. Reserve
          // the in-flight amount NOW — synchronously after the last await, so
          // concurrent buys cannot both claim the same remaining budget.
          const room = policy.policy.dailyBudget - (spent.total + buyerSpent);
          held = book.tryReserve(v.address, t.amount, room);
          if (held === null)
            return say(`daily_budget: ${t.amount} would exceed today's remaining ${Math.max(0, room - book.reserved(v.address)).toFixed(2)} once in-flight purchases (${book.reserved(v.address).toFixed(2)} reserved) are counted`);
          // P0.1 idempotency: with a durable store, every purchase gets a
          // record BEFORE anything moves. Same key + same payload = the
          // original purchase is reported back, never a second one (a retry
          // after a lost response is the normal way money gets doubled).
          // Same key + different payload = a client bug or a replay: refuse.
          if (store) {
            const key = purchase_key ?? deriveIdemKey(url, body, v.address);
            try {
              const r = store.beginBuy({ idemKey: key, payloadSeed: `${url}\n${body ?? ""}\n${v.address}`, account: v.address, amount: t.amount, asset: v.token.code, url });
              if (r.duplicate) {
                book.release(held); held = null;
                auditFor(r.payment.id)("buy.duplicate", { state: r.payment.state });
                return `duplicate_purchase: this purchase already exists (${r.payment.id}, state ${r.payment.state}${r.payment.handle ? `, handle ${r.payment.handle}` : ""}) — the original was returned instead of buying twice. Poll paydlux_payment_status for it, or use a new purchase_key for a genuinely new purchase.`;
              }
              dctxRef.v = { paymentId: r.paymentId, reservationId: r.reservationId };
              auditFor(r.paymentId)("buy.reserved", { amount: t.amount });
            } catch (e) {
              book.release(held); held = null;
              audit("buy.store_fail", { why: (e as Error).message.slice(0, 120) });
              if (e instanceof IdempotencyConflict) return `idempotency_conflict: ${e.message}`;
              return `payment store error: ${(e as Error).message}`;
            }
          }
          return null;
        },
      });
      // Escrow routes are funded by the buyer's own account, never by the agent
      // key on a vault. The key is supplied out of band by whoever runs this
      // server; without it the seller's refusal is reported as-is.
      const buyerKey = process.env.PAYDLUX_BUYER_SECRET;
      const res: PayResponse = await agent.get(url, { body, buyerKey });
      // PDX-12 round-4: a payment PARKED for human approval returns ok:false
      // with a handle on purpose — the old blanket release on !res.ok handed
      // its budget straight back, so two parked approvals could ride the same
      // room and a double approval doubled the spend. A parked payment KEEPS
      // its reservation: if approved, the ledger takes over counting; if
      // denied, the TTL frees it minutes later. Over-counting a denial for a
      // few minutes tightens the budget — releasing a pending one loosens it.
      if (!keepReservation(res)) book.release(held);
      // Mirror the outcome into the durable store (P0.1). A definitive
      // failure frees the durable reservation too — durability must not turn
      // failures into permanent holds.
      if (store && dctxRef.v) {
        if (res.ok && res.tx) {
          // The seller's tx hash is a CLAIM, never proof — verify-or-lose,
          // the buyer's side. Record it as SUBMITTED, ask the ledger right
          // now (existence + success + the payment's own identity: from us,
          // this amount, this asset), and let only that settle the hold.
          // An unverifiable claim stays SUBMITTED: held, reconciled hourly,
          // never CONFIRMED on someone's word.
          store.transition(dctxRef.v!.paymentId, "SUBMITTED", ["RECEIVED", "VALIDATED", "RESERVED"], { tx_hash: String(res.tx) });
          try { await reconcileStore(store, cfg.network as "public" | "testnet"); }
          catch (e) { console.error(`paydlux mcp: ALERT — settlement reconcile failed: ${(e as Error).message}`); }
          if (store.get(dctxRef.v!.paymentId)?.state === "CONFIRMED") {
            book.release(held);
            auditFor(dctxRef.v!.paymentId)("buy.settled", { txHash: String(res.tx) }); // ledger proof; the provisional hold's job is done
          } else {
            auditFor(dctxRef.v!.paymentId)("buy.unverified", { txHash: String(res.tx).slice(0, 80) }); // ledger has not confirmed it: hold stays
          }
        } else if (res.ok) {
          // 200 but no tx to prove settlement: the ledger decides, not the seller.
          store.transition(dctxRef.v!.paymentId, "UNKNOWN", ["RECEIVED", "VALIDATED", "RESERVED"]);
        } else if (!keepReservation(res)) {
          store.transition(dctxRef.v!.paymentId, "FAILED_DEFINITIVE", ["RECEIVED", "VALIDATED", "RESERVED"], { result_json: JSON.stringify({ reason: res.reason ?? res.error ?? null }) });
          store.release(dctxRef.v!.reservationId);
          auditFor(dctxRef.v!.paymentId)("buy.failed", { why: String(res.reason ?? res.error ?? "").slice(0, 120) });
        }
      }
      // PDX-14: only this exact status URL, for this exact handle, is pollable.
      rememberStatus(res.handle, res.statusUrl);
      const needsApproval = !res.ok && (res.handle || res.statusUrl);
      if (needsApproval && res.handle) book.park(held, res.handle);
      if (store && dctxRef.v && needsApproval && res.handle) {
        store.setHandle(dctxRef.v!.paymentId, res.handle, res.statusUrl);          // durable park: no expiry
        store.transition(dctxRef.v!.paymentId, "AWAITING_APPROVAL", ["RECEIVED"]);
        auditFor(dctxRef.v!.paymentId)("buy.parked", { handle: String(res.handle) });
      }
      return text({
        ok: res.ok,
        status: res.status,
        data: clip(res.data),
        tx: res.tx,
        order: res.order,
        escrow: res.escrow,
        needs_approval: needsApproval || undefined,
        handle: res.handle,
        status_url: res.statusUrl,
        desk: res.desk ? `${res.desk} (open this yourself — it needs the human's portal key)` : undefined,
        reason: res.reason,
        error: res.error,
        requirements: res.requirements,
        next: needsApproval
          ? "tell the human to approve on their desk, then call paydlux_payment_status with status_url and handle"
          : undefined,
      });
    });

    server.registerTool("paydlux_payment_status", {
      title: "Did the human approve?",
      description: "One status check on a parked payment, using the status_url and handle paydlux_buy returned. Only the exact status_url issued for that exact handle is accepted — any other URL, even on the same server, is refused. Polls the seller's gateway, which needs no key. Returns the settled record (with the tx hash) once decided, or the current pending state.",
      inputSchema: {
        status_url: z.string().url().describe("The status_url from paydlux_buy — never the desk link"),
        handle: z.string().describe("The payment handle from paydlux_buy"),
        wait_seconds: z.number().int().min(0).max(120).optional().describe("Keep polling up to this long inside the call. Default 0 = one check"),
      },
    }, async ({ status_url, handle, wait_seconds }) => {
      // PDX-14 round-3/4: status_url used to be whatever the caller typed, then
      // "any URL on a paid origin" — still a fetch-whatever primitive, because
      // an origin is not a grant. Now the check is exact: this handle, this URL,
      // both as issued together by a paydlux_buy from this server process.
      let issued: string | undefined, wanted = "", exact = false;
      for (const [h, u] of issuedStatus) {
        if (h === handle) { issued = u; break; }
      }
      try {
        wanted = new URL(status_url).href;
        exact = !!issued && new URL(issued).href === wanted;
      } catch { /* unparseable status_url → falls through to refusal */ }
      if (!exact)
        return text({ ok: false, reason: `refusing status_url for handle "${handle}": paydlux_payment_status only checks the exact status_url that paydlux_buy issued for that exact handle. Run paydlux_buy first — never poll an arbitrary URL.` });
      // The status_url came from a seller's response — treat it as untrusted.
      // Guarded fetch: no private targets, no redirect chasing. (PDX-02.)
      const f = (u: string) => guardedFetch(u, {}, {});
      const agent = new PaydluxAgent({
        agentKey: cfg.agentSeed, network: cfg.network,
        approvalTimeoutMs: (wait_seconds ?? 0) * 1000 + 2_000, pollMs: 2_000,
      });
      const rec = wait_seconds ? await agent.waitForApproval({ statusUrl: status_url } as any, handle)
        : await f(status_url).then((r) => (r.ok ? r.json() : Promise.resolve(null))).catch(() => null);
      if (!rec) return text({ ok: true, status: "pending", handle, note: "no decision yet — check again in a few seconds" });
      // Round-6 (auditor P0-1, verified against our own desk): the shape of a
      // status BODY decides everything. A routine `wait_seconds:0` poll of a
      // pending payment used to fall into the denial branch (no hash ⇒
      // DENIED): the grace clock started, the durable row closed, and the
      // approval that arrived minutes later could no longer settle — the
      // budget released while the human's YES still stood. The desk's
      // "approved"-without-hash record had the same disease from the other
      // side. ONE classifier, four verdicts, fail-closed to "waiting".
      const verdict = classifyStatusRecord(rec);
      const claimed = (rec as any)?.tx ?? (rec as any)?.tx_hash ?? (rec as any)?.transaction;
      if (verdict === "waiting")
        return text({ ok: true, status: "pending", handle, note: "no decision yet — check again in a few seconds" });
      // A recognised decision (denial, approved, or a claimed hash): the
      // parked reservation gets a TTL from NOW — the ledger takes over
      // counting an approval within the grace window; a denial's budget
      // returns shortly, never instantly, because settlement can trail the report.
      if (handle) book.decide(handle);
      // Durable mirror: only recognised outcomes touch the store row. Approved
      // lands in SUBMITTED carrying the seller's claimed hash — CONFIRMED is
      // the LEDGER's answer (reconcileStore: successful tx, payment from us,
      // this amount, this asset), never the seller's. A denial's row closes
      // with a grace TTL. "Approved" with no hash yet is a decision YES and
      // money NOT-YET: the row stays AWAITING_APPROVAL, its park holds on —
      // polling outlives the human's tap; only the ledger closes it.
      if (store && handle) {
        if (claimed) {
          store.decide(handle, 600_000, "SUBMITTED", String(claimed));
          void reconcileStore(store, cfg.network as "public" | "testnet").catch(() => { /* hourly retry holds */ });
        } else if (verdict === "denial") {
          store.decide(handle, 300_000, "DENIED");
        }
      }
      return text({ ok: true, decision: rec });
    });
  }

  // ------------------------------------------------------------- escrow tools
  //
  // Glama's coherence review said it plainly (Dec 2026): the server advertises
  // spend-limited escrows but gave an agent no way to MAKE one — the workflow
  // dead-ended at inspection. These three close it: create (buyer locks money
  // to an order id), release (the vault claims after the timer — under 2-of-2,
  // which is the product, not a missing feature), refund (the buyer takes the
  // money back before the timer).
  //
  // Where they surface is deliberate:
  //   * full build (operator's own vault): all three, real money, buyer key
  //     from PAYDLUX_BUYER_SECRET out of band.
  //   * --demo (directory sandbox, the tour): all three run against the
  //     throwaway TESTNET fixture — fresh friendbot-funded keys the server
  //     generated at boot — so a stranger can complete the whole loop,
  //     lock and refund with testnet money, while release stays visibly
  //     half-signed: the human co-sign is the product, demo or not.
  //   * --read-only (the operator said "no money"): none of them. A money
  //     tool touching real value is never listed where it cannot be used
  //     with consent of the person who configured the process.
  if (!cfg.readOnly || cfg.demoEscrow) {

  server.registerTool("paydlux_escrow_create", {
    title: "Lock money in escrow for an order",
    description:
      "Buyer side: locks money from the BUYER account (PAYDLUX_BUYER_SECRET env — the key " +
      "never passes through this tool) into a Stellar claimable-balance escrow for a named " +
      "order. The order id goes into the creating transaction's memo: it is how both sides " +
      "match money to a deal, so reuse it verbatim. Until release_at passes only the buyer " +
      "can take the money back (paydlux_escrow_refund); after it, only the vault can claim " +
      "(paydlux_escrow_release). The vault's daily budget, escrow ceiling and release window " +
      "are enforced HERE, before anything is submitted; an order id that is already pending " +
      "is reported back, never double-locked.",
    inputSchema: {
      order_id: z.string().min(3).max(90).describe("agreed order id — written into the transaction memo; both sides match on it"),
      amount: z.string().max(20).describe(`amount in ${cfg.token.code} (human units, up to 7 decimals), e.g. "2.0000000"`),
      hold_minutes: z.number().int().min(1).max(7 * 24 * 60).optional().describe("how long only the buyer can refund; 60 unless set"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ order_id, amount, hold_minutes }) => {
    const st = stopActive(cfg.stopFile);
    if (st) return text({ ok: false, error: `emergency_stop: ${st.reason}` });
    const buyerSecret = process.env.PAYDLUX_BUYER_SECRET;
    if (!buyerSecret)
      return text({ ok: false, error: "escrows are funded by the buyer account — set PAYDLUX_BUYER_SECRET for this process (out of band, like the vault key). This tool never accepts a key as an argument." });
    if (!/^\d+(\.\d{1,7})?$/.test(amount)) return text({ ok: false, error: `amount must be plain decimal, up to 7 decimals (got ${JSON.stringify(amount.slice(0, 20))})` });
    const num = Number(amount);
    if (!(num > 0)) return text({ ok: false, error: "amount must be greater than zero" });
    const secs = (hold_minutes ?? 60) * 60;
    // The vault object doubles as the asset authority: an escrow to this
    // vault's token is the only thing its claim can actually land.
    const v = await vault(cfg);

    // The escrow policy the 402 path enforces, enforced here too: an agent
    // that skips the endpoint must not get a wider ceiling.
    const ePolicy = {
      maxAmount: cfg.policy.escrow?.maxAmount ?? policy.policy.maxPerPayment,
      allowedVaults: cfg.policy.escrow?.allowedVaults ?? (cfg.policy.allowlist?.length ? cfg.policy.allowlist : undefined),
      allowedAssets: cfg.policy.escrow?.allowedAssets,
      minReleaseSeconds: cfg.policy.escrow?.minReleaseSeconds,
      maxReleaseSeconds: cfg.policy.escrow?.maxReleaseSeconds,
    };
    if (ePolicy.maxAmount != null && num > ePolicy.maxAmount)
      return text({ ok: false, error: `escrow_ceiling: ${amount} ${cfg.token.code} exceeds the per-escrow ceiling of ${ePolicy.maxAmount}` });
    if (ePolicy.allowedVaults && !ePolicy.allowedVaults.includes(cfg.vault))
      return text({ ok: false, error: `vault ${cfg.vault} is not in the allowed vaults for escrow` });
    const assetStr = v.token.getAssetType() === "native" ? "XLM" : v.token.toString();
    if (ePolicy.allowedAssets && !ePolicy.allowedAssets.some((a) => a.toUpperCase() === assetStr.toUpperCase()))
      return text({ ok: false, error: `asset ${assetStr} is not in the allowed escrow assets (${ePolicy.allowedAssets.join(", ")})` });
    if (ePolicy.minReleaseSeconds != null && secs < ePolicy.minReleaseSeconds)
      return text({ ok: false, error: `hold too short: policy requires at least ${Math.ceil(ePolicy.minReleaseSeconds / 60)} minutes` });
    if (ePolicy.maxReleaseSeconds != null && secs > ePolicy.maxReleaseSeconds)
      return text({ ok: false, error: `hold too long: policy allows at most ${Math.floor(ePolicy.maxReleaseSeconds / 60)} minutes` });

    const buyerKey = Keypair.fromSecret(buyerSecret);

    // Same memo = same deal. The ledger has no idempotency for claimable
    // balances, so the pre-check plus the post-failure re-check below are
    // what keep a retry from double-locking the money.
    const findPending = async () =>
      (await pendingEscrows(cfg.network, cfg.vault)).filter((e) => e.memo === order_id);
    let existing: Awaited<ReturnType<typeof findPending>> = [];
    try { existing = await findPending(); } catch { /* Horizon hiccup: create surfaces real errors */ }
    if (existing.length) {
      const dup = existing[0];
      return text({ ok: true, duplicate: true, escrow_id: dup.balanceId, order_id, amount: dup.amount, asset: dup.asset,
        release_at: new Date(dup.releaseAt * 1000).toISOString(),
        note: "this order id already has money locked to it — the existing escrow is reported, nothing was created" });
    }

    // Daily budget: the buyer's account funds the lock, so BOTH this vault's
    // confirmed spend today and the buyer's (payments + escrow creates)
    // count — exactly the accounting paydlux_buy's authorize step uses.
    const spent = await spentTodayFor(cfg.network, v.address, v.token, { includeEscrowCreates: true });
    let buyerSpent = 0;
    try {
      if (buyerKey.publicKey() !== v.address)
        buyerSpent = (await spentTodayFor(cfg.network, buyerKey.publicKey(), v.token, { includeEscrowCreates: true })).total;
    } catch { /* unknown buyer history: ledger seeding above still guards */ }
    policy.seedFromLedger(spent.total + buyerSpent);
    const verdict = policy.check({ amount: num, payee: v.address });
    if (!verdict.ok)
      return text({ ok: false, error: `${(verdict as any).rule}: ${(verdict as any).detail}` });
    const room = policy.policy.dailyBudget - (spent.total + buyerSpent);
    const held = book.tryReserve(v.address, num, room);
    if (held === null)
      return text({ ok: false, error: `daily_budget: ${num} would exceed today's remaining ${Math.max(0, room - book.reserved(v.address)).toFixed(2)} once in-flight holds (${book.reserved(v.address).toFixed(2)}) are counted` });

    try {
      const { escrow, txHash } = await createEscrow(cfg.network, {
        orderId: order_id, asset: v.token, amount, buyer: buyerKey.publicKey(),
        vault: cfg.vault, releaseAt: Math.floor(Date.now() / 1000) + secs,
      }, buyerKey);
      // Confirmed on the ledger: spentTodayFor(includeEscrowCreates) counts
      // the lock from now on, so the in-flight hold can go.
      book.release(held);
      audit("escrow.create", { order: order_id.slice(0, 40), amount, asset: assetStr, buyer: buyerKey.publicKey(), vault: cfg.vault });
      return text({ ok: true, escrow_id: escrow.balanceId, order_id, amount: escrow.amount,
        asset: escrow.asset, buyer: escrow.buyer, vault: cfg.vault,
        release_at: new Date(escrow.releaseAt * 1000).toISOString(), tx: txHash,
        next: "give the seller the order id; after release_at only the vault can claim (paydlux_escrow_release), before it only the buyer can refund (paydlux_escrow_refund)" });
    } catch (e) {
      book.release(held);
      // An ambiguous failure may have landed anyway. If the memo is on the
      // ledger now, report the escrow rather than claim a failure the buyer
      // would "retry" into a double lock.
      let landed: Awaited<ReturnType<typeof findPending>> = [];
      try { landed = await findPending(); } catch { /* report the original error */ }
      if (landed.length) {
        const rec = landed[0];
        audit("escrow.create_recovered", { order: order_id.slice(0, 40), balance: rec.balanceId });
        return text({ ok: true, recovered: true, escrow_id: rec.balanceId, order_id, amount: rec.amount, asset: rec.asset,
          release_at: new Date(rec.releaseAt * 1000).toISOString(),
          note: "the submission reported an error, but the escrow IS on the ledger — do not retry it" });
      }
      return text({ ok: false, error: (e as Error).message });
    }
  });

  server.registerTool("paydlux_escrow_release", {
    title: "Prepare the vault's claim on a due escrow",
    description:
      "Vault side, after the timer: finds the escrow by order id (memo) or escrow id, " +
      "refuses while the release timer still runs, and builds the claim signed with the " +
      "agent key. The vault's threshold is 2-of-2: the human approver's key signs the " +
      "second half, so this tool ENDS at a challenge — it hands back what to verify " +
      "(did you actually deliver this order?) and what the human does next (approve on " +
      "the approval desk, or with the approver key). Not automating that last signature " +
      "is the product working, not a missing feature.",
    inputSchema: {
      order: z.string().min(3).max(90).describe("the order id (memo), or the hex escrow id"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ order }) => {
    let escrows: Awaited<ReturnType<typeof pendingEscrows>>;
    try { escrows = await pendingEscrows(cfg.network, cfg.vault); }
    catch (e) { return text({ ok: false, error: (e as Error).message }); }
    const hits = escrows.filter((e) => e.memo === order || e.balanceId === order);
    if (!hits.length)
      return text({ ok: false, error: `no pending escrow matches ${JSON.stringify(order.slice(0, 40))} — already claimed or refunded? paydlux_pending_escrows lists what is waiting` });
    if (hits.length > 1)
      return text({ ok: false, error: `${hits.length} pending escrows match that id — release one at a time by its escrow id` });
    const hit = hits[0];
    const now = Math.floor(Date.now() / 1000);
    if (now < hit.releaseAt)
      return text({ ok: false, error: `release timer still running — ${Math.ceil((hit.releaseAt - now) / 60)} more minute(s). Until it passes, only the buyer can move this money (refund).` });
    try {
      const agent = Keypair.fromSecret(cfg.agentSeed);
      const challenge = await prepareEscrowRelease(cfg.network, hit.balanceId, cfg.vault, agent);
      audit("escrow.release_prepared", { order: hit.memo.slice(0, 40), balance: hit.balanceId, amount: hit.amount });
      return text({ ok: true, escrow_id: hit.balanceId, order_id: hit.memo, amount: hit.amount, asset: hit.asset,
        // Rendered from the ledger-side escrow fields + the challenge hash,
        // not describeChallenge (which renders payments only — a claim op
        // would be refused). The challenge was built in this process from
        // the ledger read below, so its numbers are ours, not a claim.
        challenge: [
          `claim     ${hit.amount} ${hit.asset === "native" ? "XLM" : hit.asset.split(":")[0]} from escrow ${hit.balanceId.slice(0, 16)}…`,
          `to vault  ${cfg.vault}`,
          `order     ${hit.memo} (release timer passed)`,
          `network   ${cfg.network}`,
          `signs     ${challenge.hash.slice(0, 16)}… — agent key already on it, awaiting the approver's second signature`,
        ].join("\n"),
        note: "the claim is built and half-signed by the agent key. Show the challenge lines to the human: they approve ONLY IF YOU DELIVERED this order — a completed claim moves real money with no undo. The second signature (the approver's phone) closes it; that human step is the safety the vault exists to enforce." });
    } catch (e) {
      return text({ ok: false, error: (e as Error).message });
    }
  });

  server.registerTool("paydlux_escrow_refund", {
    title: "Take back escrow money before the timer",
    description:
      "Buyer side, before the timer: returns the money in an escrow to the buyer account. " +
      "Needs PAYDLUX_BUYER_SECRET (the buyer's key, supplied out of band — never as an " +
      "argument). Only the buyer who funded the escrow can refund, and only until " +
      "release_at passes; after that the money belongs to the deal, not to either side's " +
      "unilateral reach. Accepts the escrow id, or an order id (memo) resolved through " +
      "this vault's pending list.",
    inputSchema: {
      escrow_id: z.string().min(3).max(90).describe("the escrow id, or the order id (memo) this vault holds pending"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ escrow_id }) => {
    const buyerSecret = process.env.PAYDLUX_BUYER_SECRET;
    if (!buyerSecret)
      return text({ ok: false, error: "a refund moves the buyer's money, so it needs the buyer's key: PAYDLUX_BUYER_SECRET for this process. Never as an argument." });
    let id = escrow_id;
    if (!/^[0-9a-f]{64,}$/i.test(id)) {
      // not an escrow id: treat as an order id, resolve through the vault's list
      let escrows: Awaited<ReturnType<typeof pendingEscrows>>;
      try { escrows = await pendingEscrows(cfg.network, cfg.vault); }
      catch (e) { return text({ ok: false, error: (e as Error).message }); }
      const hits = escrows.filter((e) => e.memo === escrow_id);
      if (hits.length !== 1)
        return text({ ok: false, error: hits.length
          ? `${hits.length} pending escrows match order ${JSON.stringify(escrow_id.slice(0, 40))} — refund by its escrow id`
          : `no pending escrow matches ${JSON.stringify(escrow_id.slice(0, 40))} (or it is gone — claimed/refunded)` });
      id = hits[0].balanceId;
    }
    try {
      const res = await refundEscrow(cfg.network, id, Keypair.fromSecret(buyerSecret));
      audit("escrow.refunded", { balance: id });
      return text({ ok: true, refunded: id, tx: res.txHash, note: "the money is back on the buyer account; the escrow no longer exists" });
    } catch (e) {
      return text({ ok: false, error: (e as Error).message });
    }
  });
  }

  // ------------------------------------------------------------ prompt templates
  //
  // A tool says what an agent may do; a prompt says in which order, which is
  // where the human-in-the-loop actually survives. Two sequences: check the
  // ceiling before buying, and buy exactly once.

  server.registerPrompt("paydlux_budget_review", {
    title: "Review what I am allowed to spend",
    description: "Reports the ceiling the human set and what the ledger already counts as spent today, before anything is bought.",
    argsSchema: {
      reason: z.string().optional().describe("What you were about to buy — quoted back in the report to the human"),
    },
  }, ({ reason }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          "Report my Paydlux spending position before any purchase.",
          "1. paydlux_payment_rules — the ceiling the human set, and what the ledger already counts as spent today.",
          "2. paydlux_status — which vault and token this is, and whether the XLM rent is short.",
          reason ? `3. I was about to buy: ${reason}` : "3. Nothing queued; this is a check-up.",
          "Answer in plain numbers: the ceiling, what is already gone, what is left today, and the largest single payment still allowed. Buy nothing in this turn.",
        ].join("\n"),
      },
    }],
  }));

  if (!cfg.readOnly) {
    server.registerPrompt("paydlux_buy_safely", {
      title: "Buy from a 402 seller without overspending",
      description: "The safe order of calls for one purchase: read the rules, dry-run the amount, buy once, then poll for the human's decision. Never retries a buy.",
      argsSchema: {
        url: z.string().url().describe("The paid resource the seller prices with HTTP 402"),
        amount: z.coerce.number().positive().optional().describe("What the seller asks for, in tokens — used for the dry run"),
      },
    }, ({ url, amount }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `Buy from ${url} through Paydlux, in this order:`,
            "1. paydlux_payment_rules — is the price inside the human's ceiling, and how much of today's budget is left?",
            amount
              ? `2. paydlux_check_payment with amount ${amount} — if it refuses, stop and tell the human which rule broke. Do not work around it.`
              : "2. paydlux_check_payment with the exact amount the seller asks for — if it refuses, stop and tell the human which rule broke. Do not work around it.",
            "3. paydlux_buy with this url — once. A second call creates a second approval.",
            "4. If the answer carries needs_approval: give the human the handle and status_url, then poll paydlux_payment_status. Never open the desk link yourself.",
            "5. Report the tx hash from the settled record so the human can check it on the explorer.",
          ].join("\n"),
        },
      }],
    }));
  }

  return server;
}

// ------------------------------------------------------------------- main

/**
 * P0.5/P1.3: all vault-truth questions, asked of the chain, answered as
 * fault strings (empty = vouched). Boot REFUSES to start on any fault; the
 * hourly runtime pass ALERTS on them — a signer added after boot must ring
 * a bell, not wait for the next restart.
 */
async function collectVaultFaults(cfg: Cfg): Promise<string[]> {
  let faults: string[] = [];
  try {
      const acc = await new Horizon.Server(cfg.network === "public"
        ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org", { allowHttp: false })
        .loadAccount(cfg.vault);
      // A file can ADAPT the expectation to its own custody shape (a 2-of-2
      // testnet fixture: master 1 + principal 1, thresholds 2) — it can NEVER
      // LOWER the floor: every threshold ≥2, master below every threshold,
      // exactly the named human keys as co-signers, at most maxSigners.
      const sh = cfg.shape;
      if (sh.thresholds.low < 2 || sh.thresholds.med < 2 || sh.thresholds.high < 2)
        faults.push(`configured vault_shape thresholds ${JSON.stringify(sh.thresholds)} — the floor is 2/2/2 and the file cannot lower it`);
      if (sh.masterWeight >= Math.min(sh.thresholds.low, sh.thresholds.med, sh.thresholds.high))
        faults.push(`configured master weight ${sh.masterWeight} reaches a threshold — a seed-in-a-file must never act alone`);
      if (faults.length === 0) faults = verifyVaultShape(acc, {
        address: cfg.vault,
        maxSigners: sh.maxSigners,
        signers: {
          [cfg.vault]: sh.masterWeight,
          [cfg.principalPub]: 1, // a vault without the human's principal is not a Paydlux vault
        },
        // approver and agent are weight-1 WHEN PRESENT (2-of-2 vaults lawfully
        // omit both on-chain); a present one at any other weight is a fault,
        // and any signer outside this named set is a stranger — refused.
        optional: { [cfg.agentPub]: 1, ...(cfg.approverPub ? { [cfg.approverPub]: 1 } : {}) },
        thresholds: sh.thresholds,
        token: (await vault(cfg)).token, // exactly the Asset the spend path will use — one source of truth
      });
  } catch (e) {
    faults = [`vault ${cfg.vault} could not be verified on ${cfg.network}: ${(e as Error).message}`];
  }
  return faults;
}

export async function start() {
  // DEMO mode (--demo, opt-in): boot the server with NO vault of anyone's. A
  // directory sandbox (Glama's health probe), the tour, or a curious stranger
  // on a bare laptop can then list the tools and see live answers BEFORE
  // anyone owns a vault — without --demo that same boot dies on "no vault
  // file", which makes us invisible everywhere tools get health-checked.
  // What it loads is a fresh fixture: random keys generated now, testnet
  // funds from friendbot, the same builder CI pins. Payments (buy, payment
  // status) stay FORCED off; the escrow tools open on the fixture so the
  // advertised loop is actually completable in a sandbox — with testnet
  // money only. An
  // explicit --file (or PAYDLUX_VAULT_FILE) always wins — demo fills the
  // absence of a vault, it never replaces a configured one.
  let demoTmp: string | null = null;
  if (flag("demo") && !arg("file") && !process.env.PAYDLUX_VAULT_FILE) {
    demoTmp = join(tmpdir(), `paydlux-demo-${process.pid}.json`);
    const tmp = demoTmp;
    console.error("paydlux mcp: DEMO mode — generating a throwaway TESTNET vault (fresh random keys, no real money)...");
    try {
      const fx = await buildFixtureVault(tmp);
      // The fixture buyer key goes into THIS process's env: a throwaway
      // secret for throwaway money, so a directory sandbox can run the whole
      // escrow loop — lock, list, refund — with friendbot XLM, zero setup.
      process.env.PAYDLUX_BUYER_SECRET ??= fx.buyerSecret;
      console.error(`paydlux mcp: demo vault ${fx.vault} on testnet — payments stay hidden; TESTNET escrow tools are live for rehearsal.`);
    } catch (e) {
      console.error(`paydlux mcp: demo vault generation failed (${(e as Error).message}) — is testnet Horizon reachable? Refusing to start.`);
      process.exit(1);
    }
    process.on("exit", () => { try { unlinkSync(tmp); } catch { /* already gone */ } });
    process.argv.push("--file", tmp, "--read-only");
  }
  const file = resolve(process.cwd(), arg("file") ?? process.env.PAYDLUX_VAULT_FILE ?? "paydlux-vault.json");
  const cfg = load(file);
  // demoEscrow is set ONLY for the vault file this process generated itself
  // minutes ago — never for an operator's --file, never for --read-only.
  if (demoTmp) cfg.demoEscrow = true;
  // P1.3: if the config names no stop file, its default sits NEXT TO the
  // state DB (or the vault config) — a path an operator can touch(1) into
  // existence without editing anything the buying process reads or writes.
  if (!cfg.stopFile) cfg.stopFile = `${file}.STOP`;
  if (!cfg.agentOnly) {
    // PDX-03, hardened after the round-2 re-audit (Dec 2026): a warning let
    // every existing user keep running a process that can read the owner's
    // and the approver's signing seeds. A process that buys should not sit on
    // the keys of the humans who cap it. Read-only mode may still use a legacy
    // file (it cannot spend); buying requires the agent-config shape, or an
    // explicit --allow-legacy-vault from someone who has read this message.
    if (!cfg.readOnly && !flag("allow-legacy-vault")) {
      console.error(`paydlux mcp: REFUSING to start in buy mode from ${file} — that file contains the human signing seeds.`);
      console.error(`  Fix: run \`paydlux agent-config --file ${file}\` and point --file at the file it writes (agent key + public keys only, no human seeds).`);
      console.error(`  Or accept the weaker isolation knowingly: add --allow-legacy-vault. Or buy nothing: add --read-only.`);
      process.exit(1);
    }
    console.error(`paydlux mcp: WARNING — ${file} contains the human signing seeds${cfg.readOnly ? " (read-only mode: no buying tools exposed, acceptable)" : " — started anyway via --allow-legacy-vault"}. Run \`paydlux agent-config --file ${file}\` and point --file at the result, so this process never reads a human seed.`);
  }
  // P0.5: buy mode does not start on an UNVERIFIED vault. Every number that
  // decides whether our spend can move — signers, weights, thresholds, the
  // token's trustline — is read back from the chain and compared to the
  // config BEFORE any tool exists to buy with. A stranger signer, a moved
  // threshold, a config pointing at the other network's address: no tools,
  // no buys, process exits. (The network itself is bound structurally: the
  // account is loaded from the Horizon URL of the configured network, so an
  // address from the other network does not exist and the load throws.)
  if (!cfg.readOnly) {
    const faults = await collectVaultFaults(cfg);
    if (faults.length) {
      console.error(`paydlux mcp: REFUSING to start — the on-chain vault does not match the config (${faults.length} fault(s)):`);
      for (const f of faults) console.error(`  ✗ ${f}`);
      console.error(`  Fix the vault or the config so they agree; buying mode will not run on a vault we cannot vouch for. ${HOME}`);
      process.exit(1);
    }
    console.error(`paydlux mcp: vault ${cfg.vault} verified on-chain — expected signers, weights, thresholds ${cfg.shape.thresholds.low}/${cfg.shape.thresholds.med}/${cfg.shape.thresholds.high}, token trustline all match.`);
    // P1.3: ask again, hourly. A vault that was clean at boot and gained a
    // stranger signer at noon must ALERT by ~1pm, not at the next restart.
    const recheck = setInterval(() => {
      void collectVaultFaults(cfg).then((f) => {
        if (f.length) {
          console.error(`paydlux mcp: ALERT — the on-chain vault no longer matches the config (${f.length} issue(s)) — new purchases are unsafe until this is understood:`);
          for (const x of f) console.error(`  ✗ ${x}`);
          audit("alert.vault_changed", { faults: f.length, first: String(f[0]).slice(0, 140) });
        }
      });
    }, 3_600_000);
    recheck.unref?.();
  }
  const server = buildServer(cfg);
  await server.connect(new StdioServerTransport());
  // stdout is the JSON-RPC channel. Any human-facing line goes to stderr.
  console.error(`paydlux mcp: ${cfg.network} vault ${cfg.vault}, token ${cfg.token.code}, tools ${cfg.readOnly ? "read-only" : "read + buy"}, key isolation ${cfg.agentOnly ? "agent-only config (no human seeds in this process)" : "legacy vault file (see agent-config warning)"}. ${HOME}`);
}

// Run only when this file is the entry point, so importing it in a check is
// safe. Compare realpaths, not the invocation string: npm's bin launcher runs
// this as .../node_modules/.bin/paydlux, which does not end in .js, so a
// name-based test silently turns the published command into a no-op.
const invoked = process.argv[1]
  ? pathToFileURL(existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : process.argv[1]).href
  : undefined;
if (invoked === import.meta.url) {
  start().catch((e) => { console.error("paydlux mcp failed:", (e as Error).message); process.exit(1); });
}
