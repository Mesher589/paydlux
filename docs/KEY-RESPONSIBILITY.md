# Key responsibility — who holds what, in plain words

Customer-facing guide for the non-custodial release (P2,
`docs/PRODUCTION-ROADMAP.md`). Operations detail lives in
`docs/DEPLOYMENT.md` and `docs/VAULT-ROTATION.md`; this page says what each
key **means** and what **you** are responsible for.

## The one-sentence version

Your money sits in a Stellar vault that needs **two different keys to move a
single payment**, and Paydlux never holds either of them — so Paydlux cannot
spend, freeze, or confiscate your funds, and neither can anyone who breaks
into Paydlux.

## The four keys

| Key | Who holds it | What it can do | What it cannot do |
|---|---|---|---|
| **Agent key** | The seller's machine, inside the paydlux process | Propose payments, within the policy you configured (per-payment cap, daily budget, payee allowlist, categories) | Sign anything. A proposal it makes alone is dead on the ledger. |
| **Principal key** | The seller's machine (the business half) | Co-sign a payment, manage the vault's configuration together with the approver | Pay alone. The vault threshold is 2; one key is below it. |
| **Approver key** | **Your own separate device** — the phone/browser approver (`phone-app/`) | The human half of every signature. Sees the exact payment before signing, and can refuse. | It is kept non-extractable on the device; nothing on the seller's machine can use it without you. |
| **Master key** | **Cold storage. Offline. Written down, not typed anywhere.** | Rotate and recover: replace or revoke the other keys if one is lost, stolen, or you are locked out. | Everyday payments. If the master key is ever used for a payment, something has already gone wrong. |

The vault is configured master weight 0, thresholds 2, with the principal and
approver as the two active signers. That is not a setting we apply to you —
it is the shape of every paydlux vault, and the SDK **refuses to start in buy
mode against a vault whose shape is wrong** (`stellar/vault-shape-check.ts`,
roadmap P0.5).

## What "non-custodial" commits us to

- We never ask for, transmit, or can reconstruct your principal, approver, or
  master seeds. The approver seed never travels to the seller's machine at all;
  it is imported into the approver device's WebCrypto as a **non-extractable**
  key and only the key object is persisted.
- There is no Paydlux server that holds funds, no pooled wallet, no hosted
  signing. If our website vanished tomorrow, your vault and your payments on
  the ledger would be unaffected.
- Every payment that left your vault left because **two of your own keys**
  signed those exact bytes. Our code gates, checks, and refuses — but it is
  never the source of authority.

## What you are responsible for (the honest list)

1. **The master seed.** One offline copy, more is better (two geographies is
   the standard advice). Lose the principal *and* approver keys without the
   master and the money is unrecoverable by anyone, including us. `docs/VAULT-ROTATION.md`
   walks the recovery; the drill is short, do it once before you need it.
2. **The approver device.** It is your second signature. Treat it like a
   hardware token: a lost phone is a `paydlux caps revoke` + rotation, not a
   panic (`docs/DEPLOYMENT.md` has the lost-phone runbook).
3. **The approval screen.** You are the last human gate. The app shows what
   the signed bytes actually say — pay, to, from, token, network, and the
   transaction hash it signs. If any line is not what you expected, refuse.
   Software can verify; only you can *decide*.
4. **Policy honesty.** The agent's budget and ceilings stop accidents, not
   a determined owner. Set them at what you would actually spend.
5. **The state file.** The payment store and config live on your machine with
   0600 permissions. They contain purchase history, not keys — but back them
   up (`docs/DEPLOYMENT.md` → backups) and don't put them in cloud-synced
   folders.

## If things go wrong

| Situation | What actually happens | What to do |
|---|---|---|
| Laptop stolen (agent + principal) | Nothing moves. One key below threshold cannot pay. | Rotate the agent key (routine), revoke and re-issue approval links, rotate principal via master. |
| Phone lost (approver) | Nothing moves without the approver signature; approval links die on your next `caps revoke`. | Issue a new approver, revoke the old row, rotate approver via master. |
| Both human keys lost, master kept | Money safe in vault, temporarily immobile. | `docs/VAULT-ROTATION.md` → "Recover with the master key". |
| Both human keys and master lost | The funds are gone. No backdoor exists — that is the design, not a bug. | Nothing. This is why item 1 above is non-optional. |
| Suspicious activity | `touch <config>.STOP` freezes buying at entry and at signing, fail-closed. | Then `paydlux caps revoke` your approval links, then tell us (`SECURITY.md`). |
