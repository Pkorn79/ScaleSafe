const mockTables: Record<string, any[]> = {
  payment_events: [],
  enrollments: [],
  offers_mirror: [],
};

class MockQuery {
  private rows: any[];

  constructor(private table: string) {
    this.rows = [...(mockTables[table] || [])];
  }

  select() {
    return this;
  }

  eq(column: string, value: any) {
    this.rows = this.rows.filter(row => row[column] === value);
    return this;
  }

  gte(column: string, value: string) {
    this.rows = this.rows.filter(row => String(row[column] || '') >= value);
    return this;
  }

  in(column: string, values: any[]) {
    this.rows = this.rows.filter(row => values.includes(row[column]));
    return this;
  }

  order() {
    return this;
  }

  limit(value: number) {
    this.rows = this.rows.slice(0, value);
    return this;
  }

  then(resolve: any, reject: any) {
    return Promise.resolve({ data: this.rows, error: null }).then(resolve, reject);
  }
}

jest.mock('../../src/clients/supabase.client', () => ({
  getSupabase: () => ({
    from: (table: string) => new MockQuery(table),
  }),
}));

import { paymentReconciliationService } from '../../src/services/payment-reconciliation.service';

describe('paymentReconciliationService', () => {
  beforeEach(() => {
    mockTables.nmi_silent_post_logs = [];
    mockTables.enrollments = [
      {
        id: 'enr_1',
        location_id: 'loc_1',
        contact_id: 'contact_1',
        offer_id: 'offer_1',
        email: 'phil@example.com',
        first_name: 'Philip',
        last_name: 'Korniotes',
        digital_signature: '',
        status: 'enrolled',
        payment_type: 'pif',
        processor_type: 'stripe',
        processor_subscription_id: null,
        payments_made: 1,
        payments_total: null,
        next_billing_date: null,
        billing_completed_at: null,
        completed_at: null,
        cancelled_at: null,
        enrolled_at: '2026-05-08T01:00:00.000Z',
        created_at: '2026-05-08T01:00:00.000Z',
      },
    ];
    mockTables.offers_mirror = [
      {
        id: 'offer_1',
        location_id: 'loc_1',
        offer_name: 'Maui Trip',
        payment_type: 'pif',
        price: 1,
        installment_amount: null,
        installment_frequency: null,
        num_payments: null,
      },
    ];
    mockTables.payment_events = [
      {
        id: 'pay_unlinked',
        location_id: 'loc_1',
        contact_id: 'contact_1',
        enrollment_id: null,
        offer_id: null,
        event_type: 'sale',
        processor: 'nmi',
        processor_transaction_id: 'txn_1',
        processor_subscription_id: null,
        amount: 1,
        failure_reason: null,
        source: 'nmi_silent_post',
        is_recurring: true,
        payment_number: null,
        payments_total: null,
        created_at: '2026-05-09T01:00:00.000Z',
      },
    ];
  });

  it('does not borrow program attribution for unlinked payment issues', async () => {
    const report = await paymentReconciliationService.report('loc_1', { lookbackDays: 3650 });
    const issue = report.issues.find(item => item.type === 'unassigned_payment_event');

    expect(issue).toEqual(expect.objectContaining({
      customerName: 'Philip Korniotes',
      customerEmail: 'phil@example.com',
      enrollmentId: null,
      offerId: null,
      programName: 'Unassigned payment',
      paymentType: 'unknown',
      processor: 'nmi',
    }));
  });

  it('reports a received rejected event rather than a missing postback when its subscription field is absent', async () => {
    Object.assign(mockTables.enrollments[0], { processor_type:'nmi', payment_type:'installment',
      processor_subscription_id:'sub_1', next_billing_date:'2026-01-01', payments_total:3 });
    mockTables.nmi_silent_post_logs = [{id:'log_1',location_id:'loc_1',enrollment_id:'enr_1',
      processor_subscription_id:null,created_at:new Date().toISOString(),
      action:'ignored_inconsistent_provider_result',verification_status:'failed'}];
    const report = await paymentReconciliationService.report('loc_1');
    expect(report.issues.some(i=>i.type==='nmi_postback_missing')).toBe(false);
    expect(report.issues.some(i=>i.type==='nmi_silent_post_processing')).toBe(true);
    mockTables.nmi_silent_post_logs[0].location_id='other_tenant';
    const isolated=await paymentReconciliationService.report('loc_1');
    expect(isolated.issues.some(i=>i.type==='nmi_postback_missing')).toBe(true);
  });

  it('clears repaired rejection issues only when the ledger has the matching outcome', async () => {
    mockTables.nmi_silent_post_logs = [{id:'log_1',location_id:'loc_1',enrollment_id:'enr_1',
      transaction_id:'txn_1',event_type:'transaction.sale.success',created_at:new Date().toISOString(),
      action:'ignored_inconsistent_provider_result',verification_status:'failed'}];
    Object.assign(mockTables.payment_events[0], {enrollment_id:'enr_1',event_type:'payment_failed',
      created_at:new Date().toISOString()});
    const unresolved = await paymentReconciliationService.report('loc_1');
    expect(unresolved.issues.some(i=>i.type==='nmi_silent_post_processing')).toBe(true);
    mockTables.payment_events[0].event_type='sale';
    const repaired = await paymentReconciliationService.report('loc_1');
    expect(repaired.issues.some(i=>i.type==='nmi_silent_post_processing')).toBe(false);
  });

  it('accepts intentional standalone payments but still flags missing clients and broken offer links', async () => {
    const base = { ...mockTables.payment_events[0], source: 'quick_manual_sale', is_recurring: false, created_at: new Date().toISOString() };
    mockTables.payment_events = [
      { ...base, id: 'standalone', processor_transaction_id: 'tx_standalone' },
      { ...base, id: 'broken_offer', offer_id: 'offer_1', processor_transaction_id: 'tx_offer' },
      { ...base, id: 'no_client', contact_id: '', processor_transaction_id: 'tx_no_client' },
    ];
    const report = await paymentReconciliationService.report('loc_1');
    expect(report.issues.filter(i => i.type === 'unassigned_payment_event').map(i => i.eventId).sort())
      .toEqual(['broken_offer', 'no_client']);
  });
});
