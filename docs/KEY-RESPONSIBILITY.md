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
| **Agent key** | The seller's machine, inside the paydlux process | Propose payments, within the policy you configured (per-payment cap, daily budget, payee allowlist, categories). Under a **mandate** you pre-approved on the ledger, it can also sign that exact transaction — bytes frozen, amount and destination unchangeable. | Originate anything you did not approve, or change one byte of what you approved. It is a *constrained signing key*, not a read-only token and not a blank check. |
| **Principal key** | The seller's machine (the business half) | Co-sign a payment, manage the vault's configuration together with the approver | Pay alone. The vault threshold is 2; one key is below it. |
| **Approver key** | Your approval device (phone/browser) — **read the honest note below** | The human half of every signature. Sees the exact payment before signing, and can refuse. | Pay alone. On the default setup it *starts life on the seller's machine*; it only becomes a second-device key when you complete the split procedure (`docs/DEPLOYMENT.md` → two-device split). Until then, one machine holds both human keys, and every seller start tells you so. |
| **Master key** | Should be cold storage — **honest status: `paydlux setup` creates the master, sets its weight to 0, and then throws the seed away. Today it never hands you a copy.** | Rotate and recover: with a real cold copy (and the in-health insurance step, `docs/VAULT-ROTATION.md`) it replaces or revokes the other keys when a key is lost. | Everyday payments. A master that can act alone breaks this whole design — so it never can. |

The vault is configured master weight 0, thresholds 2, with the principal and
approver as the two active signers. That is not a setting we apply to you —
it is the shape of every paydlux vault, and the SDK **refuses to start in buy
mode against a vault whose shape is wrong** (`stellar/vault-shape-check.ts`,
roadmap P0.5).

## What "non-custodial" commits us to

- We never ask for, transmit, or can reconstruct your principal, approver, or
  master seeds. On the **split** setup the approver seed is imported into the
  approver device's WebCrypto as a **non-extractable** key and only the key
  object is persisted there. **Be precise about one thing:** `paydlux setup`
  generates all your keys on the machine you run it on, so on the *default*
  (non-split) setup the approver seed does live on that one machine until you
  finish the two-device split procedure and run `paydlux approver --forget`
  (`docs/DEPLOYMENT.md`). "Two keys" is a property of the vault and the
  ledger; "two *devices*" is a property of a setup you complete. Do not skip
  the completion.
- There is no Paydlux server that holds funds, no pooled wallet, no hosted
  signing. If our website vanished tomorrow, your vault and your payments on
  the ledger would be unaffected.
- Every payment that left your vault left because **two of your own keys**
  signed those exact bytes. Our code gates, checks, and refuses — but it is
  never the source of authority.

## What you are responsible for (the honest list)

1. **The master seed.** Honest status today: `paydlux setup` does **not**
   hand you a master copy — it creates the master, sets weight 0, and discards
   the seed. So treat a current vault as a pure 2-of-2: lose the principal
   *and* approver keys and the money is unrecoverable by anyone, including us.
   (We are changing setup to print the master seed once for cold storage;
   until you have that copy, `docs/VAULT-ROTATION.md` recovery paths that
   name the master are not available to you. The vault handoff is tracked in
   `docs/PRODUCTION-ROADMAP.md`.)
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

## The other credentials your setup touches (not "the four keys", still yours)

The four-key story above is the vault. A working deployment also holds these,
and each one deserves its own line in your risk list:

| Credential | Where it lives | What it can do | What it cannot do |
|---|---|---|---|
| **Issuer / funding key** (`keys.issuer`, written into your vault file by `setup` for custom tokens) | Your vault file, 0600 | Issue more of a token *you* created; fund accounts. | Touch a USDC or XLM vault's money — those issuers are Circle's and the ledger's. |
| **Escrow-funder key** (`PAYDLUX_BUYER_SECRET`, buyer side) | Env var in the buyer's runtime | Sign escrow creates directly from its OWN account — it is a full ordinary account key, cryptographically unrestricted. | Move vault funds. It is never a vault signer (`docs/VAULT-ROTATION.md` → escrow funder). |
| **Approval portal keys** (`?k=…` desk links) | Your browser/phone URL | Open the approval desk. A bearer credential — treat the URL like a password. | Sign anything on the ledger. It is not a Stellar key at all. |

Practical consequence for the escrow-funder key especially: keep it in a
**dedicated account with only the few XLM you would shrug at losing.** A key
that creates payments is not a key to leave funded like a vault.

## If things go wrong

| Situation | What actually happens | What to do |
|---|---|---|
| Laptop stolen (agent + principal) | Nothing moves. One key below threshold cannot pay. | Rotate the agent key (routine), revoke and re-issue approval links, rotate principal via master. |
| Phone lost (approver) | Nothing moves without the approver signature; approval links die on your next `caps revoke`. | Issue a new approver, revoke the old row, rotate approver via master. |
| Both human keys lost, master kept | With today's setup you never got a master copy — so this row is aspirational until the setup handoff ships. Even with one: master weight 0 cannot lift itself; recovery needs the in-health insurance step (`docs/VAULT-ROTATION.md`). Without it: immobile permanently. | Do the setup handoff / insurance step *before* you need it. `docs/VAULT-ROTATION.md`. |
| Both human keys and master lost (or no master copy) | The funds are gone. No backdoor exists — that is the design, not a bug. | Nothing. This is why item 1 above is non-optional. |
| Suspicious activity | `touch <config>.STOP` freezes buying at entry and at signing, fail-closed. | Then `paydlux caps revoke` your approval links, then tell us (`SECURITY.md`). |
