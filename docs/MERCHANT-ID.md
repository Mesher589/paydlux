# Merchant identity — domain-bound, no KYC

Decided by the owner, 2026-12-08. The principle is the same one every paydlux
promise runs on: **identity here is provable, not promised.** No documents,
no database of persons, no third party that can be breached or pressured.

## What it is

A merchant proves who they are the way they prove they run their own website:
by **signing with the account money will arrive at, on a domain they
control.** One small file:

```
https://shop.example/.well-known/paydlux.json
```

```json
{
  "version": 1,
  "network": "testnet",
  "domain": "shop.example",
  "account": "GAXYZ…",
  "signature": "base64…"
}
```

The signature is made by `GAXYZ…`'s own secret key over exactly:

```
paydlux-binding-v1|<network>|<account>|<domain>
```

Anyone — paydlux, a buyer's agent, a curious human — can recompute that check
in a second, with no paydlux service involved.

## How a merchant publishes one (one command, once)

```
paydlux merchant bind --domain shop.example --keyfile paydlux-seller.json
```

It prints the file; put it at that URL, keep serving it over https. That's
all. The signing key is read from your 0600 key file — paydlux never asks for
it over a network and never takes it on the command line (shell history is a
leak). Re-check your own claim any time:

```
paydlux merchant verify --domain shop.example
```

## What a verified badge means — and what it does not

`shop.example ✓ domain-verified` on a rules page means, precisely:

> the holder of this account's secret key declared "this domain is mine" on
> this network, and that declaration verified when checked.

It does **not** mean paydlux trusts the business, checked anyone's
documents, or guarantees delivery. The screen says *domain-verified*, never
*trusted*. The ledger still answers every money question on its own.

The flip side is honest too: **no binding is not a bad sign** — it only says
the domain made no claim. An unverified payee is still payable; they appear
as what they are, a bare address.

## Properties by construction

- **No new trust:** verification is signature checks plus your own HTTPS
  fetch — the same trust you already place in a domain to render its pages.
- **Revocable:** delete the file (or rotate to a new account) and the claim
  disappears; nothing is cached as truth, re-verification always agrees.
- **Nothing personal stored:** paydlux records only `account → domain` as
  display metadata on the operator's own machine. Spend rules never read it.
- **SSRF-safe:** verification fetches ride the same guard as payments —
  https only, DNS pinned, private/metadata addresses refused, no redirect
  chasing. A "domain" that resolves into your intranet is refused before any
  packet leaves.
- **Cross-chain-typed:** a testnet signature means nothing on mainnet and
  back; a binding copied from another domain is a refused replay, not an
  answer.
- **v1 is ASCII-domains only** — deliberately: homoglyph display (cyrillic
  "а") is a design decision for a later day, not an accident waiting to
  happen.

## Limits stated plainly

The binding is live while the file is: a verification at map-time is stamped
as "verified when checked", and re-verification is one command. The phone
approval screen still shows the bare account: a domain label may only join
the approval display once it can travel **inside the signed bytes** the
human signs over — anything else is a label someone else chose. That upgrade
is designed for, not skipped.
