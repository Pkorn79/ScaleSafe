# NMI recurring postback hotfix

## Cause and scope

Deployed baseline: f740ea26b842f7341b28ed8e276b5e5f4ce285f0.
The comparison introduced in adff345 treated a returned processor ID as a
mismatch when the optional configured processor ID was null. Read-only live
queries reproduced this for an approved settled recurring sale and a declined
recurring sale. Bound gateway credentials returned each exact transaction,
including matching enrollment/location metadata. The configuration was unpinned;
processor migration is not established as the cause. Sale/settlement selection
and the subscription-filtered query were verified separately.

## Changes

- Only compare an optional processor pin when configured; enforce an actual pin,
  signed-event processor identity and returned transaction ID. Preserve signature,
  location and immutable configuration-binding checks.
- Record specific rejection reasons and the provider's actual processor ID.
- Populate diagnostic subscription linkage after enrollment matching. Historical
  diagnostics can also be found by enrollment. Trace no longer selects the
  nonexistent payment_events.payments_remaining column.
- Distinguish received/rejected postbacks from missing postbacks. Preserve old
  rejection logs while recognizing later matching ledger outcomes.
- History-imported failures never start dunning or send customer messages,
  including later live webhook duplicate/race paths. Successful history imports already suppressed
  receipts. No money-moving API behavior is added.
- Manual reconciliation uses exact subscription/source/action query filters,
  preserves optional processor pins and performs accounting-only history imports.
- Remove nonexistent merchants.email from recurring receipt identity lookup.
- Add merchant.recurring_postback health observation for signed unapplied
  payments. Deduplicate by transaction, preserve oldest observation on retries,
  escalate at seven days, and never label an unverified outcome a decline.
  Run after sale-event processing and in the existing hourly health sweep.

## Database prerequisite

118_nmi_postback_health.sql is an additive health-check catalog entry only.
The equivalent single-row insert was applied and read back through the existing
service API during recovery. No schema replay, permission changes, or migrations
107-112. This entry does not activate email delivery.

## Verification and limits

The final clean release candidate passed 229 suites / 2,120 tests and TypeScript checks.
The working checkout also passed 229 suites / 2,112 tests before final additions;
it contains a separate unfinished alert test suite excluded from this release.
The initial restricted run failed HTTP tests with EACCES; it was not a product failure. Targeted
tests include representative provider XML with sale plus settlement actions,
approved/declined outcomes, absent subscription fields, optional/pinned processor
IDs, invalid signatures, duplicate/race handling, tenant separation and alert
timing. Typecheck passed. See the local release record for final deployed SHA.

The two authorized historical accounting repairs used only NMI Query API and
database accounting operations. Verified provider timestamps are retained and
an operator audit links the original rejected diagnostics. The second execution
reused the exact ledger rows and did not increment counts again. Program,
consent and subscription configuration were preserved; no customer messages,
charges, refunds, retries or subscription creation were performed.

## Notification delivery is not certified

The separate operational-email candidate remains unactivated. Its existing
monitor host rejects the saved SSH identity. Health observations and log output
are not inbox delivery proof. Do not mark merchant/HQ alerts complete until
the actual email-only routes, recipients, bounded retries, deduplication and
delivery evidence are independently verified. No historical customer replay is
authorized. Keep this limitation separate from the deployed billing hotfix.

Reference: https://docs.nmi.com/reference/query (Query API timestamps are UTC).
