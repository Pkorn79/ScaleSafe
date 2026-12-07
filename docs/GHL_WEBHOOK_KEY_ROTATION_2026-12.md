# HighLevel webhook signing-key rotation

## Scope

Read-only Railway inspection identified production revision
6209124210ca5bce9123c8a5ed5e04a8816fdb40. Its shared HighLevel verifier contains
only the retiring Ed25519 key. This is an Enrollments-only compatibility hotfix;
it does not deploy the separate Evidence product or unfinished operational alerts.

HighLevel's official guide, checked December 7, 2026, specifies the cutover as
December 21, 2026 at 07:30 UTC (01:30 America/Chicago, CST). The rollout deadline
requested by the owner is before December 20.

Source: https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide/#security-verifying-webhook-authenticity

## Implementation

- Pin both published Ed25519 public keys in the shared verifier, new key first.
- Accept only when at least one key cryptographically verifies the exact body.
- Continue to the other key if one verification throws; reject if neither verifies.
- Preserve current RSA compatibility and dedicated trigger-subscription secret
  behavior. An invalid Ed25519 signature cannot fall back to either mechanism.
- Do not change bypass flags, runtime settings, schemas, tenant resolution,
  payment processing, subscriptions, workflows or stored credentials.

The shared verifier protects /webhooks/ghl, /webhooks/ghl/payment,
/webhooks/ghl/activity and /webhooks/ghl/triggers. Forms/course-activity use their
separate existing merchant authentication and are not changed.

## Test boundary

Clean isolated candidate: all 230 suites / 2,130 tests passed; TypeScript passed.

Tests pin the exact two published SPKI key values and confirm their Ed25519 type.
Two generated test keypairs exercise real signing/verification by substituting
their public keys at the crypto boundary. Both key positions work with raw body
whitespace preserved. Altered bodies, unrelated signers and malformed signatures
are rejected; an invalid Ed25519 header cannot downgrade to legacy verification.
Tests exercise the actual four routes with side-effecting controllers stubbed.

These are not messages signed by HighLevel's private keys, which we do not have.
Live provider-signed new-key delivery cannot be certified before an actual such
delivery is observed. Deployment proof must include Railway's exact successful
revision, healthy startup and live rejection of unsigned/invalid requests.
Final test counts and deployment evidence are retained in the active recovery
tracker; do not infer rollout from a local test pass.

## Cutover follow-up

After December 21 at 07:30 UTC, inspect genuine HighLevel webhook deliveries and
signature rejection rates. Confirm the new-key rollout, then remove the retiring
Ed25519 key in a small tested release as instructed by HighLevel. Do not disable
verification to resolve a delivery issue. No unattended future job was scheduled.
Do not roll back to 6209124 after the cutover: it lacks the new key.

## Larger roadmap

This deadline-driven production hotfix is separate from finishing the six-area
release. Operational email activation/verification and credential cleanup remain
open in the recovery tracker; the later audit backlog and future features follow
the current release. ScaleSafe Evidence remains separately owned.
