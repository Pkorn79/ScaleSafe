import { getSupabase } from '../clients/supabase.client';
import { commandCenterHealthRepository } from '../repositories/command-center-health.repository';

const PAGE = 200;
export const NMI_POSTBACK_CHECK = 'merchant.recurring_postback';

export function unresolvedNmiPostbacks(logs: any[], payments: any[], now = Date.now()) {
  const unresolved = new Map<string, { transactionId: string; firstSeen: string }>();
  for (const log of logs) {
    if (!log.signature_verified || !log.transaction_id
      || !['transaction.sale.success', 'transaction.sale.failure'].includes(log.event_type)) continue;
    if (payments.some(payment => payment.processor === 'nmi'
      && payment.location_id === log.location_id && payment.merchant_id === log.merchant_id
      && payment.enrollment_id === log.enrollment_id && log.enrollment_id
      && payment.processor_transaction_id === log.transaction_id
      && payment.event_type === (log.event_type === 'transaction.sale.success' ? 'sale' : 'payment_failed'))) continue;
    const action = String(log.action || '');
    const failed = ['failed', 'error'].includes(log.verification_status)
      || /error|unmatched|inconsistent|payment_event_missing/.test(action);
    const received = Date.parse(log.created_at);
    if (!Number.isFinite(received) || (!failed && now - received < 15 * 60_000)) continue;
    if (action === 'ignored_non_recurring_event' || action === 'ignored_superseded_failure') continue;
    const old = unresolved.get(log.transaction_id);
    if (!old || received < Date.parse(old.firstSeen)) {
      unresolved.set(log.transaction_id, { transactionId: log.transaction_id, firstSeen: log.created_at });
    }
  }
  const rows = [...unresolved.values()];
  return { rows, escalated: rows.filter(row => now - Date.parse(row.firstSeen) >= 7 * 86400_000).length };
}

export const nmiPostbackHealthService = {
  async checkLocation(locationId: string, merchantId: string): Promise<void> {
    const db = getSupabase();
    const logs: any[] = [];
    const payments: any[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const result = await db.from('nmi_silent_post_logs')
        .select('id,location_id,merchant_id,enrollment_id,transaction_id,event_type,signature_verified,verification_status,action,created_at')
        .eq('location_id', locationId).eq('merchant_id', merchantId).eq('signature_verified', true)
        .in('event_type', ['transaction.sale.success', 'transaction.sale.failure'])
        .order('id').range(offset, offset + PAGE - 1);
      if (result.error) throw result.error;
      const page = result.data || [];
      logs.push(...page);
      const ids = [...new Set(page.map(row => row.transaction_id).filter(Boolean))];
      if (ids.length) {
        const ledger = await db.from('payment_events')
          .select('location_id,merchant_id,enrollment_id,processor,processor_transaction_id,event_type')
          .eq('location_id', locationId).eq('merchant_id', merchantId).eq('processor', 'nmi')
          .in('processor_transaction_id', ids);
        if (ledger.error) throw ledger.error;
        payments.push(...(ledger.data || []));
      }
      if (page.length < PAGE) break;
    }
    const { rows, escalated } = unresolvedNmiPostbacks(logs, payments);
    await commandCenterHealthRepository.recordObservation({
      scopeType: 'merchant', scopeId: locationId, locationId, merchantId,
      checkKey: NMI_POSTBACK_CHECK, state: rows.length ? 'unhealthy' : 'healthy',
      severity: rows.length ? (escalated ? 'critical' : 'urgent') : null,
      failureClass: rows.length ? 'PAYMENT_STATUS_REQUIRES_INVESTIGATION' : null,
      summary: rows.length
        ? `${rows.length} signed NMI payment notification(s) have no matching ledger outcome. Investigate gateway records before collecting again; this is not proof of a declined payment.`
        : 'Signed NMI payment notifications have matching ledger outcomes.',
      metrics: { unresolved: rows.length, escalated,
        first_unresolved_at: rows.map(row => row.firstSeen).sort()[0] || null },
    });
  },
};
