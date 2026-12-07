-- Additive incident catalog entry only. Never rerun migrations 107-112.
BEGIN;
INSERT INTO public.health_check_definitions (
  check_key, contract_version, scope_type, category, cadence_seconds,
  timeout_seconds, stale_after_seconds, incident_after_seconds,
  consecutive_failure_threshold, recovery_dwell_seconds, default_severity,
  confirmation_seconds, suppressible, config
) VALUES (
  'merchant.recurring_postback', 'nmi-postback-v1', 'merchant', 'billing', 3600,
  NULL, 7200, 1, 1, 600, 'urgent', 3600, false, '{}'::jsonb
) ON CONFLICT (check_key) DO NOTHING;
COMMIT;
