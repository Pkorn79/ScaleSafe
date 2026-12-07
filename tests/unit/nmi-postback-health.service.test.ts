jest.mock('../../src/clients/supabase.client', () => ({ getSupabase: jest.fn() }));
jest.mock('../../src/repositories/command-center-health.repository', () => ({ commandCenterHealthRepository: { recordObservation: jest.fn() } }));
import { unresolvedNmiPostbacks } from '../../src/services/nmi-postback-health.service';

const now = Date.parse('2026-12-07T12:00:00Z');
const log = { location_id:'loc',merchant_id:'merchant',enrollment_id:'enrollment',transaction_id:'tx',
  signature_verified:true,event_type:'transaction.sale.success',verification_status:'failed',
  action:'ignored_inconsistent_provider_result',created_at:'2026-11-30T08:00:00Z' };
const payment = {location_id:'loc',merchant_id:'merchant',enrollment_id:'enrollment',processor:'nmi',processor_transaction_id:'tx',event_type:'sale'};

describe('NMI payment outcome investigation health', () => {
  it('raises an unresolved technical incident, not a customer-decline claim', () => {
    expect(unresolvedNmiPostbacks([log],[],now)).toEqual({rows:[{transactionId:'tx',firstSeen:log.created_at}],escalated:1});
  });
  it('does not reset the seven-day clock or duplicate an incident on retries', () => {
    const retry={...log,created_at:'2026-12-07T11:00:00Z'};
    expect(unresolvedNmiPostbacks([retry,log,retry],[],now).escalated).toBe(1);
    expect(unresolvedNmiPostbacks([retry,log,retry],[],now).rows).toHaveLength(1);
    expect(unresolvedNmiPostbacks([retry],[],now).escalated).toBe(0);
  });
  it('resolves a repaired settled payment without treating the original rejection as still open', () => {
    expect(unresolvedNmiPostbacks([log],[payment],now).rows).toEqual([]);
  });
  it('a recorded decline resolves ingestion, but a sale row cannot resolve a decline', () => {
    const failed={...log,event_type:'transaction.sale.failure'};
    expect(unresolvedNmiPostbacks([failed],[payment],now).rows).toHaveLength(1);
    expect(unresolvedNmiPostbacks([failed],[{...payment,event_type:'payment_failed'}],now).rows).toEqual([]);
  });
  it.each(['location_id','merchant_id','enrollment_id'])('does not match another %s', key => {
    expect(unresolvedNmiPostbacks([log],[{...payment,[key]:'other'}],now).rows).toHaveLength(1);
  });
  it('ignores unsigned notifications and gateway-wide batch events', () => {
    expect(unresolvedNmiPostbacks([{...log,signature_verified:false},{...log,event_type:'settlement.batch.complete'}],[],now).rows).toEqual([]);
  });
  it('does not alert on a verified failure superseded by a later approved payment', () => {
    expect(unresolvedNmiPostbacks([{...log,event_type:'transaction.sale.failure',
      action:'ignored_superseded_failure',verification_status:'verified'}],[],now).rows).toEqual([]);
  });
  it('flags a stalled intake after a grace period without alerting during normal processing', () => {
    const receiving={...log,action:'received',verification_status:'pending',created_at:'2026-12-07T11:59:00Z'};
    expect(unresolvedNmiPostbacks([receiving],[],now).rows).toEqual([]);
    expect(unresolvedNmiPostbacks([receiving],[],now+20*60_000).rows).toHaveLength(1);
  });
});
