// Paydlux on Stellar — the vault.
//
// No smart contract. The whole product is three native Stellar primitives:
//
//   1. an issued asset            -> the payment token
//   2. a multisig account         -> the vault (release needs 2 of the signers)
//   3. a pre-authenticated tx     -> the spending mandate, as a hash-signer
//
// The mandate is the interesting one. We pre-build a transaction whose
// operations are EXACTLY "pay N tokens to this payee, inside this time window,
// once", take its hash, and register that hash as a weight-1 signer on the
// vault. The agent is also weight-1, threshold is 2. So the agent can reach
// threshold only by presenting that exact transaction. It cannot change the
// amount, the payee, the window, or run it twice — the ledger says no.
//
// Verified on testnet by stellar/probe-envelope.ts before this file existed.
import {
  Account, Asset, Horizon, Keypair, Memo, Networks, Operation, StrKey,
  Transaction, TransactionBuilder,
} from "@stellar/stellar-sdk";

export type Network = "testnet" | "public";

/** stellar-sdk v17 hands back Uint8Array where v13 gave Buffer. One helper, one shape. */
export function hex(b: Uint8Array | string): string {
  return typeof b === "string" ? b : Buffer.from(b).toString("hex");
}

/**
 * Circle's own USDC issuer on Stellar. Not a wrapped token, not a bridge:
 * native, and Circle is the issuer. Anyone can put "USDC" on a token name —
 * only these two accounts are real money. Never accept any other issuer.
 */
export const USDC_ISSUER: Record<Network, string> = {
  public: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

/** A rejected Stellar transaction, with the ledger's own reason code. */
// Horizon hands back the transaction result as XDR:
//   struct TransactionResult { int64 feeCharged; TransactionResultCode resultCode; ... }
// so the code is the signed int32 at byte offset 8, not the first 8 bytes (that
// is the fee). -6 = txBAD_AUTH = "not enough signatures", which is exactly what
// a half-signed vault payment looks like.
const TX_RESULT_CODES: Record<number, string> = {
  0: "SUCCESS", [-1]: "FAILED", [-2]: "TOO_EARLY", [-3]: "TOO_LATE",
  [-4]: "MISSING_OPERATION", [-5]: "BAD_SEQ", [-6]: "BAD_AUTH",
  [-7]: "INSUFFICIENT_BALANCE", [-8]: "NO_ACCOUNT", [-9]: "INSUFFICIENT_FEE",
  [-10]: "BAD_AUTH_EXTRA", [-11]: "INTERNAL_ERROR", [-12]: "NOT_SUPPORTED",
  [-13]: "ACCOUNT_EXISTS", [-14]: "INSUFFICIENT_REWARDS",
};

/** Turn Horizon's result_xdr into a readable code, e.g. "BAD_AUTH". */
export function txResultName(resultXdr: string): string | undefined {
  try {
    const b = Buffer.from(resultXdr, "base64");
    if (b.length < 12) return undefined;
    const n = b.readInt32BE(8);
    return TX_RESULT_CODES[n] ?? `code ${n}`;
  } catch {
    return undefined;
  }
}

export class StellarTxError extends Error {
  /** The untouched SDK error, when there was one: a wrapper that erases the
   *  rejection envelope turns every downstream classifier into a guess. Carry
   *  it so submit-verdict can still READ the ledger's bytes, not our echo. */
  readonly raw?: unknown;
  constructor(public code: string, cause?: unknown, raw?: unknown) {
    super(`stellar tx rejected: ${code}`);
    this.name = "StellarTxError";
    (this as any).cause = cause;
    this.raw = raw;
  }
}

const HORIZON_URL: Record<Network, string> = {
  testnet: "https://horizon-testnet.stellar.org",
  public: "https://horizon.stellar.org",
};
const PASSPHRASE: Record<Network, string> = {
  testnet: Networks.TESTNET,
  public: Networks.PUBLIC,
};
const FRIENDBOT = "https://friendbot.stellar.org";

/** The network passphrase for a network name (needed to hash transactions). */
export function passphrase(network: Network) { return PASSPHRASE[network]; }

/** Stellar amounts are strings with at most 7 decimals. */
export type Amount = string;

export type MandateSpec = {
  payee: string;
  amount: Amount;
  /** seconds from now the mandate may first execute */
  notBefore?: number;
  /** seconds from now after which it can no longer execute */
  ttl?: number;
  /** memo attached to the payment, so the seller can match it to an order */
  memo?: string;
};

export type Mandate = {
  /** hex hash; also the signer that authorises the payment */
  hash: string;
  /** the built, unsigned transaction — hand this to the agent */
  envelope: string; // base64 xdr
  spec: MandateSpec;
  /** sequence number this envelope must be submitted at */
  sequence: string;
  expiresAt: number;
};

export type VaultSigners = {
  /** the human who owns the money */
  principal: string;
  /** the human approval key (phone / browser wallet) */
  approver: string;
  /** the agent key, handed to the software doing the buying */
  agent: string;
};

/**
 * Does a Horizon balance/payment record name this exact asset?
 *
 * The old code hard-coded "not native" in two places, which quietly made a
 * native-XLM vault blind to its own money: balance() reported 0 and paidToday()
 * reported 0 spent, so the daily budget never moved no matter how much XLM left
 * the vault. Asset identity has to be ONE comparison that handles both cases,
 * because a budget that reads as unspent is worse than no budget at all.
 *
 * Exported as a pure function so the rule is testable without funding an
 * account: this decides whether money counts against a spending mandate.
 */
export function assetMatches(token: Asset, rec: any): boolean {
  // stellar-base has no Native subclass: a native asset is an Asset whose
  // getAssetType() is "native" and whose getIssuer() is undefined. Comparing
  // constructors would silently treat XLM as a token with no issuer.
  if (token.getAssetType() === "native") {
    // Native XLM records carry asset_type "native" and no code/issuer at all.
    return rec?.asset_type === "native";
  }
  return rec?.asset_type !== "native"
    && rec?.asset_type !== "liquidity_pool_shares"
    && rec?.asset_code === token.getCode()
    && rec?.asset_issuer === token.getIssuer();
}

/**
 * Does the ON-CHAIN vault match what the config believes it is? (P0.5)
 *
 * Every number here is money: a signer nobody configured is a stranger who
 * can co-sign our spend; a threshold of 1 means one key (possibly the master
 * seed sitting in a file) moves everything; a vault loaded "from mainnet"
 * that is really a testnet address means the config points at nothing.
 *
 * The network check is STRUCTURAL: the account is loaded from the Horizon
 * URL derived from the configured network, so an address that lives on the
 * other network simply does not exist here — the load throws. What this
 * function adds is the identity audit of an account that DOES exist:
 *   - the signer set is EXACTLY the expected set (no strangers, none missing),
 *   - every signer's weight is exactly as expected (fail closed),
 *   - thresholds are exactly as expected,
 *   - the master key may never act alone (weight < low threshold),
 *   - the token the agent is told to spend has a real trustline (or the vault
 *     is native-XLM, which needs none).
 * A balance too small to ever cover maxPerPayment is a warning, not a fault:
 * an empty vault refuses to buy at spend time anyway, and "you are poor" is
 * not a configuration lie.
 *
 * Returns human-readable faults ([] = the chain vouches for this vault).
 */
export function verifyVaultShape(acc: any, expect: {
  address: string;
  maxSigners?: number;                  // cap on non-master signers (strangers multiply one config edit at a time)
  signers: Record<string, number>;      // key -> exact expected weight (master by address)
  optional?: Record<string, number>;    // key -> weight IF PRESENT (absent is fine; wrong weight faults)
  thresholds: { low: number; med: number; high: number };
  token: Asset;
}): string[] {
  const faults: string[] = [];
  // both shapes must pass: the Horizon JSON record (.account) and the SDK
  // Account model (.accountId() method) — whichever caller hands us.
  const named = typeof acc?.accountId === "function" ? acc.accountId() : String(acc?.account ?? "");
  if (named !== expect.address)
    faults.push(`account record names ${named || "?"}, expected ${expect.address}`);

  const onChain = (acc.signers ?? []) as any[];
  const seen = new Map<string, number>();
  for (const s of onChain) {
    if (s.key === expect.address) { seen.set(expect.address, Number(s.weight)); continue; }
    if (s.type === "sha256_hash" || s.type === "preauth_tx") continue; // protocol-internal, not co-signers
    seen.set(String(s.key), Number(s.weight));
  }
  if (expect.maxSigners !== undefined && seen.size > expect.maxSigners)
    faults.push(`${seen.size} co-signers on the account, config expects at most ${expect.maxSigners}`);
  for (const [key, w] of Object.entries(expect.signers)) {
    const actual = seen.get(key);
    if (actual === undefined) faults.push(`signer ${key} is configured (weight ${w}) but NOT on the account`);
    else if (actual !== w) faults.push(`signer ${key} has weight ${actual} on-chain, config expects ${w}`);
  }
  for (const [key, w] of Object.entries(expect.optional ?? {})) {
    const actual = seen.get(key);
    if (actual !== undefined && actual !== w) faults.push(`optional signer ${key} has weight ${actual} on-chain, config expects ${w}`);
  }
  for (const [key, w] of seen) {
    if (!(key in expect.signers) && !(key in (expect.optional ?? {})))
      faults.push(`UNEXPECTED signer ${key} weight ${w} — not in the vault config; refusing to trust a co-signer we cannot name`);
  }

  const th = acc?.thresholds ?? {};
  for (const lvl of ["low", "med", "high"] as const) {
    const actual = Number(th[`${lvl}_threshold`]);
    if (!Number.isInteger(actual)) faults.push(`${lvl} threshold is not a number on-chain (read ${th[`${lvl}_threshold`]})`);
    else if (actual !== expect.thresholds[lvl]) faults.push(`${lvl} threshold is ${actual} on-chain, config expects ${expect.thresholds[lvl]}`);
  }

  // The master seed is the one key that lives in files. If it can reach any
  // threshold alone, every file-permission story in this codebase is moot.
  const masterW = seen.get(expect.address) ?? 0;
  const lowT = Number(th.low_threshold);
  if (Number.isFinite(lowT) && masterW >= lowT && lowT > 0)
    faults.push(`master key weight ${masterW} meets/exceeds low threshold ${lowT} — the vault seed could act alone`);

  if (expect.token.getAssetType() !== "native") {
    const code = expect.token.getCode(), iss = expect.token.getIssuer()!;
    const has = ((acc.balances ?? []) as any[]).some((b) => b.asset_type !== "native" && b.asset_code === code && b.asset_issuer === iss);
    if (!has) faults.push(`vault has no trustline for ${code}:${iss.slice(-6)} — it could never hold the token the agent is told to spend`);
  }
  return faults;
}

/**
 * Turn a token name from a config file into an Asset.
 *
 * "XLM" is not a token. It is the ledger's own currency, and it behaves
 * differently in one way that breaks code written for tokens: an account does
 * not need a trustline to receive it. Passing Asset("XLM", someIssuer) would
 * build a *fake* asset that merely happens to be called XLM — and the ledger
 * would then demand a trustline for an asset that cannot have one, while
 * assetMatches() would refuse to count the real XLM that actually arrived.
 *
 * So the name is resolved here, in one place, and every caller gets either a
 * real native asset or a real code+issuer pair.
 */
export function parseToken(code: string, issuer?: string): Asset {
  const c = (code ?? "").toUpperCase();
  if (c === "XLM" || c === "NATIVE") {
    if (issuer) throw new Error(`XLM has no issuer. Do not pass one (got ${issuer}).`);
    return Asset.native();
  }
  if (!c) throw new Error("token code is empty");
  if (!issuer) throw new Error(`token ${c} needs an issuer account`);
  return new Asset(c, issuer);
}

export class StellarVault {
  readonly horizon: Horizon.Server;
  readonly network: Network;
  readonly address: string;
 token: Asset;
  signers: VaultSigners;

  private constructor(address: string, token: Asset, signers: VaultSigners, network: Network) {
    this.address = address;
    this.token = token;
    this.signers = signers;
    this.network = network;
    this.horizon = new Horizon.Server(HORIZON_URL[network]);
  }

  // ---------------------------------------------------------------- lifecycle

  /** Fund a key on testnet. No captcha, no phone, no faucet hunt. */
  static async fundTestnet(kp: Keypair) {
    const r = await fetch(`${FRIENDBOT}?addr=${encodeURIComponent(kp.publicKey())}`);
    if (!r.ok) throw new Error(`friendbot failed: ${r.status} ${await r.text()}`);
    return kp.publicKey();
  }

  /**
   * Create a vault. `issuer` signs the token; the vault account itself is a
   * multisig whose release threshold needs principal + approver, or agent +
   * a pre-authorised mandate hash. Nothing else reaches threshold.
   *
   * `tokenIssuer` separates two roles that are the same account for a custom
   * token and different accounts for real USDC. Circle mints USDC, so on
   * mainnet the account that pays to create the vault is the seller's wallet
   * while the token's issuer is Circle's — we hold no key for it and must not
   * pretend to. Pass the issuer's public key there and the asset is built from
   * it instead of from `issuer`.
   */
  static async create(opts: {
    network: Network;
    issuer: Keypair;
    principal: Keypair;
    approver: Keypair;
    agent: Keypair;
    tokenCode: string;
    tokenIssuer?: string;
    vaultSeed?: string;
    startingBalance?: string;
  }): Promise<StellarVault> {
    const { network, issuer, principal, approver, agent } = opts;
    const vault = opts.vaultSeed ? Keypair.fromSecret(opts.vaultSeed) : Keypair.random();
    const h = new Horizon.Server(HORIZON_URL[network]);
    const pass = PASSPHRASE[network];

    // 1. the vault account itself
    await sub(h, pass, (await tb(h, issuer.publicKey(), undefined, pass))
      .addOperation(Operation.createAccount({
        destination: vault.publicKey(),
        startingBalance: opts.startingBalance ?? "10",
      })).setTimeout(300).build(), issuer);

    // 2. signers + thresholds, in one atomic tx.
    //    master weight 0: the vault's own seed can never act alone again.
    // The trustline has to ride in this same transaction: once masterWeight is
    // 0 the vault seed cannot sign anything on its own, so a later changeTrust
    // would need two human signatures before the vault can even hold tokens.
    //
    // XLM gets no trustline at all. It is the ledger's own currency, so
    // changeTrust on it is not merely unnecessary — the ledger rejects the
    // operation, which would abort this whole transaction and leave a vault
    // that exists but has no signers and no thresholds.
    const token = parseToken(opts.tokenCode, opts.tokenIssuer ?? (opts.tokenCode.toUpperCase() === "XLM" ? undefined : issuer.publicKey()));
    const setup = (await tb(h, vault.publicKey(), undefined, pass))
      .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: principal.publicKey(), weight: 1 } }))
      .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: approver.publicKey(), weight: 1 } }))
      .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: agent.publicKey(), weight: 1 } }))
      .addOperation(Operation.setOptions({ masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 }));
    if (token.getAssetType() !== "native") {
      setup.addOperation(Operation.changeTrust({ asset: token, limit: "100000000" }));
    }
    await sub(h, pass, setup.setTimeout(300).build(), vault);

    return new StellarVault(vault.publicKey(), token, {
      principal: principal.publicKey(), approver: approver.publicKey(), agent: agent.publicKey(),
    }, network);
  }

  /**
   * A vault that settles in real Circle USDC instead of a test token.
   * Circle mints USDC, so there is no issuer key for us to hold: the vault
   * just needs a trustline, and money arrives from an exchange or Circle's
   * faucet on testnet. Everything else (mandates, thresholds, replay) is the
   * same code.
   */
  static usdcToken(network: Network) { return new Asset("USDC", USDC_ISSUER[network]); }

  /** Add a USDC trustline to an existing vault (needs both human keys). */
  async trustUsdc(principal: Keypair, approver: Keypair, limit = "1000000") {
    return sub(this.horizon, PASSPHRASE[this.network], (await this.tb(this.address))
      .addOperation(Operation.changeTrust({ asset: StellarVault.usdcToken(this.network), limit }))
      .setTimeout(300).build(), principal, approver);
  }

  /** Point this vault at USDC instead of a custom token. */
  useUsdc() { this.token = StellarVault.usdcToken(this.network); return this; }

  /** Re-attach to an existing vault by account id. `issuer` is omitted for XLM. */
  static async load(address: string, tokenCode: string, issuer: string | undefined, signers: VaultSigners, network: Network) {
    const h = new Horizon.Server(HORIZON_URL[network]);
    const acc = await h.loadAccount(address);
    const found = acc.signers ?? [];
    if (!found.some((s) => s.key === signers.principal)) {
      throw new Error(`${address} is not a Paydlux vault (principal ${signers.principal} is not a signer)`);
    }
    return new StellarVault(address, parseToken(tokenCode, issuer), signers, network);
  }

  // ------------------------------------------------------------------ money

  /** The seller must opt in to holding our token before we can pay them. */
  async trustToken(seller: string, limit = "100000000", sellerKeypair: Keypair) {
    // XLM needs no trustline — every account on the ledger can already hold it.
    // Sending changeTrust for a native asset is an outright ledger error, so
    // this is a no-op rather than a call that would abort the transaction.
    if (this.isNative) return;
    await sub(this.horizon, PASSPHRASE[this.network], (await this.tb(seller))
      .addOperation(Operation.changeTrust({ asset: this.token, limit }))
      .setTimeout(300).build(), sellerKeypair);
  }

  /** Move tokens into the vault. Only the vault's signers can move them out. */
  async deposit(amount: Amount, from: Keypair) {
    await sub(this.horizon, PASSPHRASE[this.network], (await this.tb(from.publicKey()))
      .addOperation(Operation.payment({ destination: this.address, asset: this.token, amount }))
      .setTimeout(300).build(), from);
    return this.balance();
  }

  /**
   * Has this transaction already been applied? Horizon de-duplicates an
   * identical resubmission and returns the original result, so "submit
   * succeeded" does NOT mean "money moved just now". Sellers must check.
   */
  async txExists(hash: string): Promise<boolean> {
    const r = await fetch(`${HORIZON_URL[this.network]}/transactions/${hash}`).catch(() => null);
    return !!r && r.ok;
  }

  /**
   * Does a Horizon balance/payment record name *this* vault's token?
   *
   * The old code hard-coded "not native" in two places, which quietly made a
   * native-XLM vault blind to its own money: balance() reported 0 and
   * paidToday() reported 0 spent, so the daily budget never moved no matter how
   * much XLM left the vault. Asset identity has to be one comparison that
   * handles both cases, because a budget that reads as unspent is worse than no
   * budget at all.
   */
  private isOurAsset(rec: any): boolean {
    if (this.isNative) {
      // Native XLM records carry asset_type "native" and no code/issuer at all.
      return rec.asset_type === "native";
    }
    return rec.asset_type !== "native"
      && rec.asset_type !== "liquidity_pool_shares"
      && rec.asset_code === this.token.getCode()
      && rec.asset_issuer === this.token.getIssuer();
  }

  /** True when this vault settles in XLM itself rather than a token. */
  // stellar-base has no Native subclass: a native asset is an Asset whose
  // getAssetType() is "native" and whose getIssuer() is undefined. Comparing
  // constructors would silently treat XLM as a token with no issuer.
  get isNative(): boolean { return this.token.getAssetType() === "native"; }

  async balance(account = this.address): Promise<Amount> {
    const acc = await this.horizon.loadAccount(account);
    const b = (acc.balances as any[]).find((x) => this.isOurAsset(x));
    return b?.balance ?? "0";
  }

  // --------------------------------------------------------------- mandates

  /**
   * What this vault already paid `payee` in the current UTC day, according to
   * the ledger — not according to this process's memory.
   *
   * Why this exists: the daily budget was counted in a `PolicyEngine` array that
   * lives only in RAM. Restart the seller and the counter resets to zero, so the
   * mandate the banner advertises is only as strong as the process uptime. A
   * seller with `--daily 20` who restarts twice can pay out 60. The ledger
   * already recorded every payment that went through, so the honest number is a
   * query away, and it survives restarts, crashes and redeploys.
   */
  async paidToday(payee: string): Promise<Amount> {
    // A payee that is not an address string compares unequal to every `to`
    // field on the ledger, so the walk finds nothing and reports 0 spent — a
    // budget that reads as unspent, which is the exact failure this query
    // exists to prevent. Fail loudly instead.
    if (typeof payee !== "string" || !/^G[A-Z2-7]{55}$/.test(payee)) {
      throw new Error(`paidToday needs a payee account id (G…56 chars), got `
        + (payee && typeof payee === "object"
            ? `an object — pass payee.address, not the payee record`
            : JSON.stringify(payee)));
    }
    const start = new Date(); start.setUTCHours(0, 0, 0, 0);
    let total = 0;
    let cursor: string | undefined;
    // Payments are walked backwards from newest, stopping at the UTC midnight
    // boundary, so the cost is proportional to today's traffic and not to the
    // account's whole history.
    for (let page = 0; page < 10; page++) {
      const url = `${HORIZON_URL[this.network]}/accounts/${this.address}/payments`
        + `?order=desc&limit=200${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`ledger payments query failed: ${res.status}`);
      const recs: any[] = (await res.json())?._embedded?.records ?? [];
      if (!recs.length) break;
      for (const e of recs) {
        if (new Date(e.created_at).getTime() < start.getTime()) return total.toFixed(7);
        // Only `payment` records have to/from (live Horizon; claims are
        // `claim_claimable_balance` and carry no `to` — the old second name in
        // this filter never matched anything. Round-4 audit, PDX-18 family.)
        if (e.type !== "payment") continue;
        if (e.to !== payee) continue;
        // Native XLM counts too. Skipping it here is how an XLM vault would pay
        // its whole daily budget and still be told it had the full budget left.
        if (!this.isOurAsset(e)) continue;
        total += Number(e.amount);
      }
      cursor = recs[recs.length - 1].paging_token;
    }
    return total.toFixed(7);
  }

  /**
   * Build a mandate and register it on the vault.
   *
   * Returns the envelope (base64 XDR) to hand to the agent plus its hash. The
   * agent submits it with its own signature; the pre-auth signer supplies the
   * second. The agent cannot alter it: any edit changes the hash, and the hash
   * is the signer.
   */
  async createMandate(spec: MandateSpec, principal: Keypair, approver: Keypair): Promise<Mandate> {
    if (spec.payee === this.address) throw new Error("payee cannot be the vault");
    if (!(Number(spec.amount) > 0)) throw new Error("amount must be positive");

    const acc = await this.horizon.loadAccount(this.address);
    const now = Math.floor(Date.now() / 1000);
    const notBefore = now + (spec.notBefore ?? -60);
    const expiresAt = now + (spec.ttl ?? 3600);

    // The setOptions below takes sequence S+1, so the envelope must claim S+2.
    const eb = (await this.tbAt(this.address, BigInt(acc.sequence) + 1n))
      .addOperation(Operation.payment({
        destination: spec.payee, asset: this.token, amount: spec.amount,
      }))
      .setTimebounds(notBefore, expiresAt);
    if (spec.memo) eb.addMemo(Memo.text(spec.memo));
    const envelope = eb.build();
    const hash = hex(envelope.hash());

    // register the hash as a weight-1 signer. Two signatures now exist that
    // reach threshold 2: (agent + this hash) and (principal + approver).
    // setOptions needs med threshold 2, so registering a mandate always takes
    // both human keys. The agent can never write its own spending rules.
    //
    // A pre-auth transaction is bound to a sequence number, so exactly ONE
    // mandate can be live: the newest. Any older one is already in the past and
    // can never run again. We revoke the old ones in the same transaction so
    // the state is never ambiguous — one open order at a time, on purpose.
    const b = await this.tb(this.address);
    for (const s of (acc.signers ?? []).filter((s) => s.key.startsWith("T") && s.weight > 0)) {
      b.addOperation(Operation.setOptions({ signer: { preAuthTx: StrKey.decodePreAuthTx(s.key), weight: 0 } }));
    }
    b.addOperation(Operation.setOptions({ signer: { preAuthTx: hash, weight: 1 } }));
    await sub(this.horizon, PASSPHRASE[this.network], b.setTimeout(expiresAt - now + 60).build(), principal, approver);

    return { hash, envelope: envelope.toXDR(), spec, sequence: (BigInt(acc.sequence) + 2n).toString(), expiresAt };
  }

  /** The agent's side: sign the envelope and submit. That is all it can do. */
  async executeMandate(mandate: Mandate, agentKeypair: Keypair) {
    const tx = new Transaction(mandate.envelope, PASSPHRASE[this.network]);
    tx.sign(agentKeypair);
    return sub(this.horizon, PASSPHRASE[this.network], tx);
  }

  /**
   * The human path: approve a payment directly. Needs principal + approver,
   * so a stolen agent key cannot use it and a stolen phone cannot use it alone.
   */
  async release(payee: string, amount: Amount, principal: Keypair, approver: Keypair, memo?: string) {
    const b = (await this.tb(this.address))
      .addOperation(Operation.payment({ destination: payee, asset: this.token, amount }))
      .setTimeout(300);
    if (memo) b.addMemo(Memo.text(memo));
    return sub(this.horizon, PASSPHRASE[this.network], b.build(), principal, approver);
  }

  /**
   * Create an account that does not exist yet, with a starting balance. Same two
   * signatures as release(), because it is the vault's money moving.
   *
   * This exists because a plain payment to an address that has never been
   * funded is refused by the ledger (`op_no_destination`) — proven on the mainnet
   * vault when topping up the demo's agent account. So "send XLM to a brand new
   * wallet" (the demo agent, a seller's fresh payee, an owner's new cold
   * account) needs createAccount, not payment. Only XLM can do this: a token
   * payment to an unfunded account can never work, because that account would
   * also need a trustline.
   */
  async fund(destination: string, amount: Amount, principal: Keypair, approver: Keypair, memo?: string) {
    if (!this.isNative) throw new Error("only XLM can create an account; a token needs a trustline first");
    const b = (await this.tb(this.address))
      .addOperation(Operation.createAccount({ destination, startingBalance: amount }))
      .setTimeout(300);
    if (memo) b.addMemo(Memo.text(memo));
    return sub(this.horizon, PASSPHRASE[this.network], b.build(), principal, approver);
  }

  /**
   * Kill every outstanding mandate at once. Any accepted transaction bumps the
   * vault's sequence, which invalidates all pre-authorized hashes pointing at a
   * later sequence. This is the panic button: it needs principal + approver,
   * so a stolen agent key cannot pull it and a stolen phone cannot pull it alone.
   */
  async revokeAll(principal: Keypair, approver: Keypair) {
    const acc = await this.horizon.loadAccount(this.address);
    const outstanding = (acc.signers ?? []).filter((s) => s.key.startsWith("T") && s.weight > 0);
    if (!outstanding.length) return null;
    const b = await this.tb(this.address);
    for (const s of outstanding) {
      // Horizon returns the preauth signer as a strkey "T…" — decode it back to
      // the raw 32-byte hash the SDK expects.
      b.addOperation(Operation.setOptions({ signer: { preAuthTx: StrKey.decodePreAuthTx(s.key), weight: 0 } }));
    }
    const res = await sub(this.horizon, PASSPHRASE[this.network], b.setTimeout(300).build(), principal, approver);
    return { revoked: outstanding.length, tx: res?.hash };
  }

  /** Rotate the agent key: a compromised agent is replaced, mandates die with it. */
  async rotateAgent(oldAgent: Keypair, newAgentPub: string, human: Keypair) {
    return sub(this.horizon, PASSPHRASE[this.network], (await this.tb(this.address))
      .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: oldAgent.publicKey(), weight: 0 } }))
      .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: newAgentPub, weight: 1 } }))
      .setTimeout(300).build(), human, oldAgent);
  }

  /** Who can sign for this vault right now. */
  async signerSummary() {
    const acc: any = await this.horizon.loadAccount(this.address);
    const t = acc.thresholds ?? {};
    return {
      thresholds: {
        low: t.low_threshold ?? t.lowThreshold,
        med: t.med_threshold ?? t.medThreshold,
        high: t.high_threshold ?? t.highThreshold,
      },
      signers: (acc.signers ?? []).map((s: any) => ({
        key: s.key, weight: s.weight,
        type: s.key.startsWith("T") ? "preauth-mandate" : s.weight === 0 ? "disabled-master" : "key",
      })),
    };
  }

  // ---------------------------------------------------------------- plumbing

  private async tb(pub: string) {
    return tb(this.horizon, pub, undefined, PASSPHRASE[this.network]);
  }
  private async tbAt(pub: string, at: bigint) {
    return tb(this.horizon, pub, at, PASSPHRASE[this.network]);
  }
}

async function tb(h: Horizon.Server, pub: string, afterSeq: bigint | undefined, pass: string) {
  const acc = afterSeq === undefined
    ? await h.loadAccount(pub)
    : new Account(pub, afterSeq.toString());
  return new TransactionBuilder(acc, { fee: (await h.fetchBaseFee()).toString(), networkPassphrase: pass });
}

async function sub(h: Horizon.Server, _pass: string, tx: Transaction, ...signers: Keypair[]) {
  if (signers.length) tx.sign(...signers);
  const rawHash: any = tx.hash();
  const hash: string = typeof rawHash === "string" ? rawHash : Buffer.from(rawHash).toString("hex");
  // A gateway timeout (502/503/504, 429, network drop) is not a verdict — the
  // transaction may or may not have reached the ledger. Retry, but NEVER
  // blindly: ask the ledger for our own hash first, so a submitted-but-timed-
  // out transaction can never be double-applied or silently lost.
  const transient = (e: any) => {
    const st = e?.response?.status;
    if (typeof st === "number") return st === 429 || st >= 500;
    return /timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang/i.test(String(e?.message ?? e));
  };
  const applied = async () => {
    try {
      const seen: any = await h.transactions().transaction(hash).call();
      return seen ? !!seen.successful : null;
    } catch { return null; }
  };
  for (let attempt = 1; ; attempt++) {
    try {
      return await h.submitTransaction(tx);
    } catch (e: any) {
      let codes: string[] | undefined;
      try { codes = e?.resultResultCodes?.()?.results; } catch { /* shape differs */ }
      codes ??= e?.response?.data?.extras?.result_codes?.results;
      const resultXdr = e?.response?.data?.extras?.result_xdr;
      const named = resultXdr ? txResultName(resultXdr) : undefined;
      const detail = codes?.join(",") || named || resultXdr || e?.message || String(e);
      const dup = /tx_dup|txDUP|duplicate/i.test(String(detail));
      if (transient(e) || dup) {
        const seen = await applied();
        if (seen === true) return { hash } as any; // applied — the ledger says so
        if (seen === false) throw new StellarTxError(`transaction applied but FAILED on ledger: ${detail}`, e);
        // ~30s total backoff: long enough to outlast a horizon gateway storm,
        // short enough that a genuinely-down network still fails in one human
        // breath. Exponential: 2s, 4s, 8s, 16s.
        if (attempt < 5) { await new Promise((r) => setTimeout(r, 2000 * 2 ** (attempt - 1))); continue; }
      }
      throw new StellarTxError(detail, e);
    }
  }
}

export { Keypair, Asset, Networks };
