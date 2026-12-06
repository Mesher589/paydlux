# Paydlux Threat Model — Option A

> Written by the audit conversation (2026-12-06). Mitigation status for each case is
> tracked by the roadmap's P0/P1 annotations and SECURITY.md's audit rounds.


**Scope:** Customer-operated, non-custodial-first Stellar deployment.  
**Out of scope:** Paydlux-hosted custody/signing (Option B), production XRPL and production EVM.

This is a working threat model. It must be reviewed whenever a new payment rail, signing role, public endpoint or deployment mode is added.

## 1. Assets to protect

1. Customer funds and Stellar account control.
2. Principal, approver, agent and escrow-funder credentials.
3. On-ledger mandate configuration and signer thresholds.
4. Spending policy and reservations.
5. Pending approvals, payment handles and idempotency records.
6. Transaction XDR and the human-readable transaction display.
7. Customer identity, merchant metadata and transaction history.
8. Software release integrity and update channel.

## 2. Security objectives

- A compromised or prompt-injected agent cannot exceed its mandate.
- A seller cannot choose buyer policy, redirect funds or forge proof of settlement.
- A compromised MCP/desk process cannot obtain principal or approver keys.
- The approver signs only the transaction that was displayed and approved.
- Concurrent requests, retries, restarts and ambiguous network outcomes cannot create budget overspend or duplicate payments.
- Remote URLs cannot turn Paydlux into an SSRF or arbitrary-fetch proxy.
- Customer can stop new payments and recover from a compromised agent/device.

## 3. Adversaries and capabilities

| Adversary | Assumed capability | Primary controls |
|---|---|---|
| Prompt-injected or compromised agent | Supplies hostile tool arguments, repeats calls, attempts policy manipulation | On-ledger mandate, strict schemas, policy engine, reservations, idempotency |
| Malicious seller | Returns false prices, status URLs, memos, order state or delivery claims | Buyer-side term validation, exact status URL binding, ledger verification, escrow limitations |
| Malicious website | Attempts CSRF, XSS, clickjacking or credential theft against portal | Origin checks, CSP, secure cookies, output encoding, session revocation |
| Network attacker | Manipulates DNS, redirects, responses or availability | TLS, DNS/IP validation, pinning, redirect revalidation, byte limits, timeouts |
| Local unprivileged user | Reads or replaces local vault/config files or IPC | File permissions, ownership, symlink checks, least privilege, local host binding |
| Compromised agent host | Reads agent credential and controls agent runtime | Agent key constrained by ledger mandate; no principal/approver secrets on host |
| Compromised approval device | Attempts unauthorised signing or key extraction | Device isolation, secure key storage, transaction-level verification, revocation/recovery |
| Compromised Paydlux dependency/release | Executes malicious code in customer process | Lockfile, dependency review, provenance, signed/reproducible releases, audit |
| Operator error | Misconfigures limits, network, issuer, signers or keys | Strict startup validation, on-chain configuration verification, safe defaults |

## 4. Key abuse cases

### T-01: Agent spends beyond daily budget

**Path:** Agent splits purchases, races requests, uses a second process, or routes funds through escrow.  
**Required controls:** Atomic reservation per funding account and UTC period; comprehensive ledger operation accounting; durable pending state; multi-process coordination where supported.  
**Verification:** Concurrent tests across processes, escrow fixtures from real Horizon responses, restart tests and ledger reconciliation.

### T-02: Agent or seller changes escrow terms

**Path:** Seller supplies amount, asset, issuer, vault, claimant or release predicate that benefits the seller.  
**Required controls:** Buyer-side schema validation and explicit policy bounds; independently verified transaction XDR; approved asset/issuer allowlist; safe release window; no reliance on seller assertion as delivery proof.  
**Verification:** Fuzz terms and assert invalid or unsupported combinations fail before signing.

### T-03: Principal or approver key theft

**Path:** MCP/desk reads full vault file, logs secrets, follows a symlink, or imports a key into an extractable store.  
**Required controls:** Separate key roles; agent-only config; strict file permissions; isolated approver device; no secret logging; secure key storage; rotation and recovery.  
**Verification:** Secret scan, file-permission tests, runtime inspection and compromise drill.

### T-04: Approval display/signing mismatch

**Path:** Server displays a harmless summary while signing a different XDR, or malicious content exploits the renderer.  
**Required controls:** Decode the exact transaction bytes on the approval device; compare network, source, destination, asset, amount, memo, sequence, time bounds, operations and hash; reject unknown operations.  
**Verification:** Mutate each transaction field and assert the display or signature path rejects it.

### T-05: Status endpoint abused as arbitrary fetch

**Path:** Agent supplies a public URL, swaps path/handle, or reuses another purchase's status URL.  
**Required controls:** Durable exact mapping `paymentId/handle → exact status URL`; no origin-only grant; SSRF protections still apply.  
**Verification:** Cross-handle, path-substitution, scheme, redirect, DNS and replay tests.

### T-06: Duplicate payment after timeout or retry

**Path:** Transaction is submitted but response is lost; agent retries and causes a second transfer.  
**Required controls:** Durable idempotency key; transaction hash persisted before/at submission; status reconciliation before resubmission; ambiguous outcome remains reserved.  
**Verification:** Fault injection after submit and before response; repeat request and verify one on-ledger transfer.

### T-07: Vault configuration changed outside Paydlux

**Path:** Unexpected signer, threshold or master weight is added directly on-chain.  
**Required controls:** Verify account configuration against expected signer set and thresholds before buying; alert and fail closed on mismatch.  
**Verification:** Change each signer/threshold in a test account and verify refusal.

### T-08: Network guard bypass

**Path:** IPv4/IPv6 special address, DNS rebinding, redirect, unusual port, oversized response or custom fetch bypass.  
**Required controls:** Scheme restrictions, resolve-and-pin, full special-range handling, redirect revalidation, byte-based limits, timeouts, guarded production transport.  
**Verification:** Adversarial SSRF corpus and transport tests.

### T-09: Malicious or malformed policy

**Path:** Config uses strings, NaN, infinity, negative values, contradictory bounds, unknown fields or category overrides.  
**Required controls:** Strict runtime schema; reject invalid config at startup; category limits can only tighten; immutable validated snapshot per request.  
**Verification:** Fuzz configuration and verify no invalid input produces a more permissive effective policy.

### T-10: Compromised device or lost approver

**Path:** Stolen phone/browser session or lost recovery material is used to approve payments.  
**Required controls:** Session/device revocation; approver key rotation; emergency vault signer changes; user-visible device management; recovery drill.  
**Verification:** Simulate lost device and compromised portal session.

## 5. Residual risks to disclose

- A user who deliberately shares or loses their principal/approver keys can lose funds; software cannot reverse a valid on-ledger transfer.
- A compromised customer host may misuse any key legitimately present on that host, within that key's authority.
- A seller-provided delivery assertion is not independent proof of delivery. Escrow can enforce a time/claim/refund condition, but cannot prove off-chain goods or services arrived unless a trusted independent oracle or dispute mechanism exists.
- Stellar network, Horizon availability, issuer controls, trustline behaviour and asset issuer risk remain external dependencies.
- A browser-based approver is not equivalent to a hardware-backed native signer.
- A local single-instance reservation store does not protect a multi-instance deployment unless it provides cross-process atomicity.

## 6. Security review triggers

A fresh threat-model review is mandatory before:

- Adding a new chain or asset type.
- Adding a hosted service that can see or sign transactions.
- Adding a new key role or changing signer thresholds.
- Adding batch, session, delegated or recurring payments.
- Changing escrow claim/refund predicates.
- Adding a new public endpoint or remote fetch path.
- Changing the approval display or transaction decoder.
- Changing persistence, concurrency or deployment topology.