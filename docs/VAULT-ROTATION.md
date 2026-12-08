# Vault rotation, revocation and recovery — runbook

The vault is just a Stellar account with weighted signers, so every move
below is one `setOptions` transaction, signed to the vault's medium
threshold. On the canonical Paydlux vault that means **two of** principal,
approver, agent (master weight 0). Whoever runs these commands should do it
with the `stellar-cli` or a short SDK script on a machine that holds the
human keys — never inside the agent/MCP process (it must never be able to
re-sign itself back in).

The invariants every step must leave behind (the MCP boot check refuses to
buy otherwise — see `verifyVaultShape` in `stellar/vault.ts`):

- master weight 0, every threshold 2/2/2;
- the signer set exactly the named keys at their named weights;
- at most `maxSigners` (default 3) co-signers;
- a `vault_shape` block in every agent config that matches the chain.

## Rotate the agent key (routine; the key the world tries to steal)

Run on a machine holding principal + approver seeds.

1. Generate the new agent keypair locally (`Keypair.random()`, never printed).
2. Build a vault transaction with **two** setOptions operations, in this order:
   a. `addSigner(newAgentPub, weight 1)` — additive, the old key still works
      mid-flight, no window where the agent is locked out;
   b. `setOptions(signer: { ed25519PublicKey: oldAgentPub, weight: 0 })` —
      weight 0, then it is pruned automatically (weight-0 signers cost no rent).
3. Sign with principal + approver, submit to the vault's network.
4. `paydlux agent-config` from a vault file carrying the NEW agent seed;
   point the MCP `--file` at the result. Restart the agent.
5. Boot must print `verified on-chain`. The old key is dead at the ledger:
   the account no longer honours a weight-0 signer, whatever it signs.

Rotation is also the FIX for "we do not know what that process held":
rotate agent, then re-verify, then resume buying.

## Revoke a signer (compromised approver / unexpected co-signer found)

Same shape as 2b: a `setOptions` dropping the signer to weight 0, signed by
enough *other* signers to cross med threshold. If the compromised key is
one of only two live co-signers and the other is not enough to reach 2,
use the recovery path below instead (you cannot ask a thief to co-sign
their own eviction).

A boot that reports `UNEXPECTED signer … not in the vault config` IS the
revocation alarm: someone added a key. Do not just edit the config to
accept it — evict it (this section) and audit who could sign at the time
(thresholds say: at least two keys, including one human).

## Recover with the master key (read the conditions first — this section
describes a vault you prepared, not the default one)

**Three conditions, all required:** (1) your setup actually handed you the
master seed — `paydlux setup` as of 0.1.37 does **not**; it discards it
(`docs/KEY-RESPONSIBILITY.md` says so plainly; the handoff is on the
roadmap). (2) You ran the in-health insurance step below while at least two
named signers still signed — a weight-0 master cannot lift itself, ever.
(3) At least two named keys still co-sign the raise (master + one surviving
human key, or master + the agent key). Zero human keys and no prepared
master: the vault is unreachable by design.

Only path that works when fewer than two named signers survive: the master
seed. On the canonical vault its weight is 0, so it cannot sign alone —
raise it first. If the master seed is also gone, the vault is unrecoverable
by design; the money is only reachable by the signers it still names.
This is the cost of "no single key, ever, moves anything" — say it out loud
before going to mainnet.

1. The master weight can only be raised by a transaction signed to the
   CURRENT threshold. So recovery via master is only reachable while at
   least two named keys still sign (master 1 + one human key = 2 = med):
   the master alone — even in cold storage — cannot lift itself. An agent
   that could self-raise out of a 2-of-3 is an agent that escapes every
   threshold in this document, so this limitation is the design, not a bug.
2. With master 1 + one surviving human key co-signing: do a full rotation
   (new principal, new approver, new agent, master back to 0) in ONE
   transaction set, in the additive-then-drop order above.
3. If the agent is the ONLY signer left and the master seed is not in cold
   storage, the funds are unreachable. Say that out loud, in full, before
   going to mainnet — then keep the master seed in cold storage (next
   section), which is exactly why it exists.
4. Re-run `paydlux agent-config`, restart, confirm `verified on-chain`.

## Master seed in cold storage (the insurance, non-optional)

While everything is healthy: print or air-gap the master seed, weight 0 on
the account, never in any file the agent can see. Cold master + threshold 2
means: whoever owns the running keys is locked out of recovery (they cannot
lift the master alone), and the humans are never fully locked out. This is
the shape `THREAT-MODEL.md` assumes. (A pre-authored recovery transaction
does not work as insurance: Stellar binds mandate sequences to one use and
an expiry it cannot defer past its timebounds — cold storage is the real
thing.)

## Escrow funder / buyer key (PAYDLUX_BUYER_SECRET)

This key is NOT a vault signer and must not be. It pays escrow creates
directly from its own account (`stellar/agent.ts` refuses to spend the
agent key there). Keep it in a dedicated account funded with only the XLM
you are willing to lose in one bad day (single-digit XLM to start; the
daily vault budget never sees it — it counts AGAINST the budget, PDX-11).
Rotation is trivial: new keypair, fund a few XLM, replace the env var,
restart. Drain it on suspicion: it can only ever lose its own balance.

## What "rotate" never fixes

Budget bugs, seller collusion, a bad policy: those are code and config, not
keys. The vault checks at boot (`verifyVaultShape`) verify IDENTITY, not
intent — a correctly-shaped vault running a bad policy is still a bad buy.
See `PRODUCTION-READINESS.md` for what gates spend.
