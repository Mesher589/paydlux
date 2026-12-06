# Paydlux Production Specification

> Written by the audit conversation (2026-12-06) from the Option-A decision; kept as
> written. Implementation status per section lives in `PRODUCTION-ROADMAP.md`
> (annotated) and the plain-language gates in `PRODUCTION-READINESS.md`.


**Status:** Baseline specification for the non-custodial-first release  
**Scope:** Stellar production path first. XRPL and EVM remain separate future release tracks.  
**Normative language:** MUST, MUST NOT, SHOULD and MAY describe release requirements.

> This document defines the target production contract. It is not a claim that the current repository already satisfies every requirement. Current implementation notes are explicitly separated from acceptance criteria.

## 1. Product decision

Paydlux will launch with **Option A: non-custodial, customer-operated infrastructure**.

- The customer controls the vault, principal and approver authority, funding accounts, and recovery material.
- The customer operates the payment components that can request or submit transactions. Paydlux, as software publisher, does not take possession of customer principal or approver keys.
- A constrained agent credential may be present in the customer's own runtime. It MUST NOT be sufficient to bypass the on-ledger mandate or human approval threshold.
- Any separate escrow funding credential MUST be customer-controlled, dedicated to that purpose, balance-limited, and isolated from the principal and approver credentials.
- Paydlux-hosted marketing, documentation or demo services MUST NOT silently become a hosted signing or custody service.
- Option B (hosted Paydlux-operated payment infrastructure or custody) is explicitly out of scope for this release. It requires a separate architecture, threat model, legal review and release approval.

“Non-custodial” describes the operator and key-control model; it does not mean the software has no signing capability. The customer may run software that holds a constrained agent or seller-side signing key. The authority of each key MUST be documented and technically limited.

## 2. Launch scope and exclusions

### In scope

1. Stellar Classic payment flow and ledger verification.
2. Customer-operated vault and approval desk.
3. Agent/MCP integration using constrained credentials.
4. Spending policies, reservations and ledger reconciliation.
5. Human approval using the supported portal/mobile flow.
6. Stellar claimable-balance escrow only where the complete lifecycle is verified and tested.
7. Secure installation, configuration, updates, backup and recovery for a customer-operated deployment.

### Out of scope for the first production release

- Paydlux holding customer principal or approver keys.
- Paydlux-operated pooled customer wallets or omnibus accounts.
- Hosted signing on behalf of customers.
- EVM production settlement or EVM escrow.
- XRPL production settlement.
- Claims that seller self-attestation is independent proof of delivery.
- Automatic execution when policy, approval, network or ledger state is ambiguous.

Experimental code may remain in the repository, but unsupported rails MUST be disabled by default and MUST NOT be reachable through the production package or configuration accidentally.

## 3. Actors and responsibilities

| Actor | Responsibility | Must not be trusted to |
|---|---|---|
| Customer / account owner | Defines policy; controls principal and approver authority; funds accounts | Assume agent or seller claims are true |
| AI agent | Requests a purchase and supplies untrusted purchase context | Set or weaken policy; approve its own exception |
| MCP / SDK runtime | Validates request, checks policy, reserves budget, orchestrates payment | Override the ledger mandate or fabricate settlement |
| Approval desk | Presents exact transaction details and collects the human decision | Change the transaction after it is approved |
| Approver device | Independently verifies transaction bytes and signs the approved transaction | Sign a transaction whose displayed fields differ from its bytes |
| Seller / resource server | Quotes price, identifies resource, reports order state | Choose buyer policy, funding account or buyer signing authority |
| Stellar network | Authoritative transaction and account state | Be treated as available when Horizon data is stale or incomplete |
| Paydlux publisher | Ships software, documentation and updates | Receive customer private keys as part of the Option A service |

## 4. Trust boundaries

1. **Untrusted request boundary:** Agent prompts, tool arguments, seller metadata, HTTP 402 responses, status URLs, memos and all remote response bodies are untrusted.
2. **Policy boundary:** Validated customer configuration and durable budget state determine whether a request can proceed. Invalid or unavailable policy state blocks payment.
3. **Signing boundary:** Principal, approver, agent and escrow-funder credentials are distinct roles. Secrets MUST NOT be copied into logs, tool output, crash reports or unrelated processes.
4. **Approval boundary:** The human approves a transaction, not a seller-provided summary. The device MUST verify the actual transaction bytes and network context.
5. **Ledger boundary:** Horizon is an observation/submission interface; confirmed Stellar ledger state is authoritative. A successful HTTP response alone is not proof of settlement.
6. **Persistence boundary:** Payment handles, reservations, approvals and reconciliation state must survive process restart. A single-process deployment may use a transactional local store; a multi-instance deployment requires a shared transactional store.
7. **Network boundary:** Remote URLs and DNS results are hostile. SSRF controls, TLS validation, response limits and timeouts apply to every server-side fetch path.

## 5. Security invariants (release blockers)

The following invariants are non-negotiable. Each MUST have at least one positive test, one negative/adversarial test and, where applicable, a test using a captured external protocol response.

| ID | Invariant | Required evidence |
|---|---|---|
| PDLX-INV-01 | An agent credential alone cannot transfer funds outside its exact on-ledger mandate. | On-chain signer/threshold tests; tampered XDR rejected |
| PDLX-INV-02 | Principal and approver keys are not present in the agent/MCP runtime. | Runtime configuration tests; secret scan; process boundary review |
| PDLX-INV-03 | No payment executes unless the complete policy check passes. | MCP/SDK integration tests for every entry point |
| PDLX-INV-04 | Total committed spend never exceeds the configured budget due to concurrency, escrow, retries, or multiple processes. | Atomic reservation tests; multi-process tests; ledger reconciliation tests |
| PDLX-INV-05 | Pending or ambiguous payments remain budget-reserved until their outcome is definitive. | Delayed approval, timeout, crash and restart tests |
| PDLX-INV-06 | Each purchase is executed at most once, including retries and lost responses. | Idempotency and duplicate-submission tests |
| PDLX-INV-07 | Only the exact status URL issued for a specific payment handle can be queried for that handle. | Cross-handle, path-substitution, origin and replay tests |
| PDLX-INV-08 | The approver sees and signs the same transaction that the server submits. | Byte-level XDR/display parity and tampering tests |
| PDLX-INV-09 | Account, network, asset issuer, amount, destination, memo, predicates and expiry are validated against policy. | Captured XDR/Horizon fixtures and negative tests |
| PDLX-INV-10 | Unknown, stale, incomplete or malformed ledger/policy state fails closed. | Fault injection and malformed configuration tests |
| PDLX-INV-11 | No unsupported chain or payment rail can be activated by an incidental configuration value. | Build/package and feature-flag tests |
| PDLX-INV-12 | Sensitive material is never emitted in logs, errors, MCP responses or diagnostics. | Automated secret-leak tests and log review |
| PDLX-INV-13 | A process restart cannot erase a pending payment, approval, reservation or idempotency record. | Crash/restart integration tests |
| PDLX-INV-14 | Every settlement is reconciled to a confirmed ledger transaction and exact expected operation. | Mainnet/testnet read-only reconciliation tests |
| PDLX-INV-15 | Customer can revoke or rotate compromised agent and approver access without relying on the compromised process. | Operational recovery drill |

## 6. Payment lifecycle contract

Every payment MUST have a durable record with a stable internal ID and an idempotency key. A payment lifecycle is:

`RECEIVED → VALIDATED → RESERVED → AWAITING_APPROVAL | READY_TO_SUBMIT → SUBMITTED → CONFIRMED → RECONCILED`

Terminal alternatives include `DENIED`, `FAILED_DEFINITIVE`, `EXPIRED_DEFINITIVE` and `CANCELLED_DEFINITIVE`. `UNKNOWN` is a non-terminal state: it MUST retain its reservation until reconciliation establishes the outcome.

Rules:

- A request MUST be validated before any signing or submission operation.
- The budget reservation MUST be acquired atomically before a payment can proceed.
- An approval-pending response MUST NOT release the reservation.
- A timeout after submission MUST be treated as `UNKNOWN`, not as failure.
- Retrying the same idempotency key MUST return or reconcile the original payment; it MUST NOT create another transfer.
- A reservation is released only after a definitive denial/failure/cancellation or after a confirmed settlement has been incorporated into the ledger snapshot.
- Escrow funding counts against the relevant budget when the claimable balance is created. Refunds/claims change accounting only after the relevant ledger operation is confirmed and the accounting policy explicitly defines the treatment.

## 7. Spending policy contract

Policy MUST be validated at startup and on every update. Invalid configuration prevents buying mode from starting.

The policy model MUST define:

- Per-payment ceiling.
- Daily and, if enabled, rolling-period budgets.
- Asset identity by network, asset code and issuer (not symbol alone).
- Seller/payee allowlist and denylist precedence.
- Optional category limits and the mapping from a purchase to a category.
- Funding account(s) included in the budget.
- Treatment of fees, escrow locks, refunds, external/manual transfers and failed transactions.
- UTC period boundary and behaviour for transactions spanning a boundary.

Category limits may tighten the base policy but MUST NOT widen it. Missing, malformed, contradictory or stale values MUST NOT silently fall back to a permissive value.

Budget calculation MUST include confirmed ledger outflows and all live reservations for the same funding account and budget period. The reservation store MUST provide atomic compare-and-reserve semantics. A process-local mutex is acceptable only for a documented single-process mode; it is not sufficient evidence for multi-instance deployment.

## 8. Key and account model

The implementation MUST keep these roles distinct:

- **Principal:** customer-controlled recovery/administrative authority.
- **Approver:** customer-controlled human approval authority, preferably isolated on a separate device.
- **Agent:** constrained credential; never sufficient to bypass mandate thresholds.
- **Escrow funder:** dedicated, limited-balance customer-controlled credential/account if separate funding is required.
- **Seller:** seller's own account and credentials, unrelated to buyer authority.

At startup and before sensitive operations, Paydlux MUST verify the on-ledger account's network, master weight, signer identities and weights, low/medium/high thresholds, and unexpected signers against the configured expected state. A mismatch blocks buying mode.

Secret storage requirements:

- Restrictive file permissions and ownership checks where supported.
- Atomic writes and safe symlink handling.
- No plaintext secrets in repository, examples, logs or crash dumps.
- Explicit key rotation, revocation and recovery procedures.
- Agent/MCP configuration contains only the minimum credential and public metadata it needs.
- The production signer MUST independently validate transaction semantics before signing.

## 9. Network and remote-data contract

Every server-side HTTP request MUST:

- Permit only explicitly supported schemes (HTTPS in production unless a narrowly scoped local exception is documented).
- Reject loopback, private, link-local, multicast, reserved and otherwise non-public destinations, including IPv4-mapped IPv6 cases.
- Resolve and pin the destination safely; defend against DNS rebinding.
- Disable automatic redirects or revalidate every redirect target before following it.
- Enforce connection, header and body timeouts.
- Enforce a byte-based response limit while streaming.
- Validate content type and schema before consuming response data.
- Avoid logging credentials, signed payloads or sensitive query parameters.

A payment status query MUST use the exact URL recorded for the corresponding handle. An origin allowlist alone is insufficient.

## 10. Persistence and deployment modes

### Initial supported mode: customer-operated, single instance

- One customer-controlled host/process group per vault.
- A durable transactional local store (for example SQLite with appropriate locking, journaling, file permissions and backup) for payments, reservations, handles, approvals and idempotency.
- Explicit refusal to start a second writer for the same local state unless safe coordination is implemented.
- Backups and recovery tested before production use.

### Future supported mode: customer-operated multi-instance

- Shared transactional database (for example PostgreSQL).
- Database-level atomic reservation and idempotency constraints.
- Worker leases and crash recovery.
- Explicit migration and backup/restore procedures.

The product MUST NOT claim multi-instance budget safety while using only process-local reservations.

## 11. Observability and operations

The production deployment MUST provide:

- Structured, redacted logs with correlation IDs.
- Audit events for policy changes, approvals, denials, signing and settlement.
- Alerts for budget reconciliation mismatches, unexpected signer changes, stale pending payments, repeated submission failures, Horizon outages and suspicious access.
- A kill switch that blocks new purchases without depending on the agent process.
- A documented incident response and key-compromise playbook.
- Tested backup restore, vault recovery, key rotation and rollback procedures.
- Health checks that distinguish process health from ledger/reconciliation health.

## 12. API and adapter boundaries

Public SDK/MCP contracts MUST distinguish at least:

- `check`: dry-run only; no reservation, signature or submission.
- `buy`: validated purchase; idempotent; returns a stable payment ID and explicit state.
- `status`: accepts a payment ID/handle and resolves only its stored status endpoint; never arbitrary URLs.
- `approve` / `deny`: bind to one exact payment and one exact transaction hash.
- `rules`: read/update validated customer policy; updates are audited and cannot weaken on-ledger constraints.
- `reconcile`: internal/operator action; read-only against the ledger and safe to repeat.

Blockchain integrations MUST sit behind a provider boundary with explicit capabilities. A provider must declare supported assets, operation types, finality model, signing model, escrow model and recovery semantics. A rail is unavailable unless its provider passes the same security gates. Stellar is the initial production provider; XRPL and EVM are future providers, not implied by the shared interface.

## 13. Definition of production-ready

A release may be called production-ready for a stated deployment mode only when all of the following are true:

1. Every PDLX-INV invariant has passing automated evidence.
2. Unit, integration, adversarial, concurrency, crash/restart and package-consumer tests pass.
3. External Stellar responses used by accounting are captured fixtures, not invented mocks.
4. Mainnet read-only reconciliation has been exercised against real transaction history.
5. Independent security review/penetration test has no unresolved Critical or High findings.
6. All Medium findings are fixed or have documented, time-bounded risk acceptance by the owner.
7. Key compromise, recovery, backup restore and incident response drills are completed.
8. The exact published package artifact has been installed and tested in a clean environment.
9. Legal and compliance review is completed for the actual operating jurisdictions and product claims.
10. Unsupported rails and hosted custody remain disabled.

A green CI run alone is not production certification. A mainnet demo or successful payment is not an independent security audit.