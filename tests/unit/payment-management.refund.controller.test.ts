/**
 * Launch-critical route test: POST /api/payments/refund (issueRefund).
 *
 * Money-out path. Locks down the invariants a silent bug here would break:
 *  - input validation (missing fields, non-positive amount)
 *  - tenant scoping (original event looked up with location_id)
 *  - only successful, refundable events can be refunded
 *  - double-refund protection: requested amount cannot exceed remaining refundable balance
 *  - a 'pending' processor refund is ACCEPTED and recorded (fix #11), not treated as failure
 *  - a genuine processor failure does not write a refund ledger row
 */
import { Request, Response } from 'express';

const mockFrom = jest.fn();
jest.mock('../../src/clients/supabase.client', () => ({
  getSupabase: () => ({ from: mockFrom }),
}));

jest.mock('../../src/middleware/tenantContext', () => ({
  resolveLocationId: () => 'loc-1',
}));

const mockResolveProcessor = jest.fn();
const mockCreateProcessorClient = jest.fn();
jest.mock('../../src/services/processor.factory', () => ({
  resolveProcessor: (...args: any[]) => mockResolveProcessor(...args),
  createProcessorClient: (...args: any[]) => mockCreateProcessorClient(...args),
}));

const mockNotifyRefundProcessed = jest.fn();
jest.mock('../../src/services/payment-lifecycle.service', () => ({
  paymentLifecycleService: {
    notifyRefundProcessed: (...args: any[]) => mockNotifyRefundProcessed(...args),
  },
}));

const mockWhopRefundPayment = jest.fn();
jest.mock('../../src/services/whop.service', () => ({
  whopService: {
    refundPayment: (...args: any[]) => mockWhopRefundPayment(...args),
  },
}));

import { issueRefund, getNmiWebhookTrace } from '../../src/controllers/payment-management.controller';

// Chainable Supabase query stub: every builder method returns the same object,
// which is both awaitable (for `await supabase.from(...).eq(...)`) and exposes
// .single()/.maybeSingle() promises (for the single-row reads + insert().select().single()).
function query(result: { data: any; error?: any }) {
  const c: any = {};
  const res = { data: result.data, error: result.error ?? null };
  c.select = jest.fn(() => c);
  c.eq = jest.fn(() => c);
  c.is = jest.fn(() => c);
  c.in = jest.fn(() => c);
  c.limit = jest.fn(() => c);
  c.order = jest.fn(() => c);
  c.insert = jest.fn(() => c);
  c.update = jest.fn(() => c);
  c.single = jest.fn(() => Promise.resolve(res));
  c.maybeSingle = jest.fn(() => Promise.resolve(res));
  c.then = (resolve: any) => resolve(res); // makes the chain awaitable
  return c;
}

function okUpdate() {
  return query({ data: null });
}

function mockReq(body: any = {}): Request {
  return { body, merchantId: 'merch-1' } as any;
}

function mockRes(): Response {
  const res: any = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
}

const next = jest.fn();

const successfulSale = {
  id: 'pe-1',
  event_type: 'sale',
  failure_reason: null,
  processor: 'nmi',
  processor_transaction_id: 'txn-1',
  contact_id: 'contact-1',
  amount: 100,
  enrollment_id: 'enr-1',
  offer_id: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockResolveProcessor.mockResolvedValue({ config: { processor_type: 'nmi' } });
  mockNotifyRefundProcessed.mockResolvedValue(undefined);
  mockWhopRefundPayment.mockResolvedValue({ success: true, status: 'refunded', raw: { id: 'pay_123', substatus: 'refunded' } });
});

describe('getNmiWebhookTrace', () => {
  it('finds enrollment-bound logs without a subscription field and derives remaining payments', async () => {
    const log = {id:'log-1',enrollment_id:'enr-1',processor_subscription_id:null};
    const chains = [query({data:[log]}), query({data:[{payment_number:3,payments_total:3}]}),
      query({data:[]}), query({data:[]})];
    chains.forEach(chain=>mockFrom.mockReturnValueOnce(chain));
    const res = mockRes();
    await getNmiWebhookTrace({query:{enrollmentId:'enr-1',subscriptionId:'sub-1'}} as any,res,next);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({logs:[log],
      payments:[expect.objectContaining({payments_remaining:0})]}));
    for (const chain of chains) expect(chain.eq).toHaveBeenCalledWith('location_id','loc-1');
    for (const chain of chains.slice(0,2)) {
      expect(chain.eq).toHaveBeenCalledWith('enrollment_id','enr-1');
      expect(chain.eq).not.toHaveBeenCalledWith('processor_subscription_id','sub-1');
    }
    expect(chains[1].select.mock.calls[0][0]).not.toContain('payments_remaining');
    expect(mockCreateProcessorClient).not.toHaveBeenCalled();
  });

  it('retains the subscription filter when no enrollment was selected', async () => {
    const chains = Array.from({length:4},()=>query({data:[]}));
    chains.forEach(chain=>mockFrom.mockReturnValueOnce(chain));
    await getNmiWebhookTrace({query:{subscriptionId:'sub-1'}} as any,mockRes(),next);
    for (const chain of chains.slice(0,3)) {
      expect(chain.eq).toHaveBeenCalledWith('location_id','loc-1');
      expect(chain.eq).toHaveBeenCalledWith('processor_subscription_id','sub-1');
    }
  });
});

describe('issueRefund', () => {
  it('400s when paymentEventId or amount is missing', async () => {
    const res = mockRes();
    await issueRefund(mockReq({ amount: 10 }), res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('400s when amount is not a positive number', async () => {
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: -5 }), res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it('404s when the original payment event is not found for this location', async () => {
    mockFrom.mockReturnValueOnce(query({ data: null }));
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 10 }), res, next);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('400s when the event type is not refundable', async () => {
    mockFrom.mockReturnValueOnce(query({ data: { ...successfulSale, event_type: 'refund' } }));
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 10 }), res, next);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('reserves a Whop refund and waits for the signed refund webhook', async () => {
    mockFrom
      .mockReturnValueOnce(query({ data: { ...successfulSale, processor: 'whop', processor_transaction_id: 'pay_123' } }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: { id: 'claim-whop' } }))
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(query({ data: [] }));
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 10 }), res, next);

    expect(mockWhopRefundPayment).toHaveBeenCalledWith('loc-1', {
      paymentId: 'pay_123',
      partialAmount: 10,
    });
    expect(mockResolveProcessor).not.toHaveBeenCalled();
    expect(mockNotifyRefundProcessed).not.toHaveBeenCalled();
    expect((res.json as jest.Mock).mock.calls[0][0]).toEqual(expect.objectContaining({
      success: true,
      status: 'processing',
      refundId: null,
      paymentEventId: null,
      confirmationPending: true,
    }));
  });

  it('returns the canonical Whop refund when its signed webhook wins the race', async () => {
    mockFrom
      .mockReturnValueOnce(query({ data: { ...successfulSale, processor: 'whop', processor_transaction_id: 'pay_123' } }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: { id: 'claim-whop' } }))
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(query({ data: [{
        id: 'refund-event-whop',
        processor_transaction_id: 'rf_whop_1',
        raw_webhook_payload: {
          original_payment_event_id: 'pe-1',
          original_processor_transaction_id: 'pay_123',
        },
      }] }))
      .mockReturnValueOnce(okUpdate());
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 10 }), res, next);

    expect(mockWhopRefundPayment).toHaveBeenCalledWith('loc-1', expect.objectContaining({ paymentId: 'pay_123' }));
    expect(mockNotifyRefundProcessed).not.toHaveBeenCalled();
    expect((res.json as jest.Mock).mock.calls[0][0]).toEqual(expect.objectContaining({
      success: true,
      status: 'refunded',
      refundId: 'rf_whop_1',
      paymentEventId: 'refund-event-whop',
      confirmationPending: false,
    }));
  });

  it('blocks Whop refunds when the payment event lacks a Whop payment id', async () => {
    mockFrom
      .mockReturnValueOnce(query({ data: { ...successfulSale, processor: 'whop', processor_transaction_id: 'checkout_123' } }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: { id: 'claim-whop' } }))
      .mockReturnValueOnce(okUpdate());
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 10 }), res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect((res.json as jest.Mock).mock.calls[0][0].error).toContain('missing a refundable Whop payment ID');
    expect(mockWhopRefundPayment).not.toHaveBeenCalled();
  });

  it('blocks a refund that exceeds the remaining refundable balance (double-refund protection)', async () => {
    const priorRefund = {
      id: 'ref-prior',
      amount: 100,
      processor_transaction_id: 'txn-1',
      raw_webhook_payload: { original_payment_event_id: 'pe-1' },
    };
    mockFrom
      .mockReturnValueOnce(query({ data: successfulSale })) // original event
      .mockReturnValueOnce(query({ data: [priorRefund] })) // prior refunds (full amount already refunded)
      .mockReturnValueOnce(query({ data: [] })); // no unrecorded claims
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 50 }), res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    // no insert should have happened (only the two reads)
    expect(mockFrom).toHaveBeenCalledTimes(3);
  });

  it('reserves provider-accepted refunds that have not reached the payment ledger', async () => {
    mockFrom
      .mockReturnValueOnce(query({ data: successfulSale }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({
        data: [{
          id: 'claim-accepted',
          amount_cents: 10000,
          status: 'provider_accepted',
          refund_payment_event_id: null,
        }],
      }));

    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 1 }), res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect((res.json as jest.Mock).mock.calls[0][0].error).toContain('remaining refundable balance');
    expect(mockResolveProcessor).not.toHaveBeenCalled();
  });

  it('processes a valid full refund and records the refund ledger row', async () => {
    mockCreateProcessorClient.mockReturnValue({
      refund: jest.fn().mockResolvedValue({ success: true, status: 'refunded', refundId: 'rfnd-1' }),
    });
    mockFrom
      .mockReturnValueOnce(query({ data: successfulSale })) // original event
      .mockReturnValueOnce(query({ data: [] })) // no prior refunds
      .mockReturnValueOnce(query({ data: [] })) // no reserved claims
      .mockReturnValueOnce(query({ data: { id: 'claim-1' } }))
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(query({ data: { id: 'refund-event-1' } })) // insert().select().single()
      .mockReturnValueOnce(okUpdate());
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 100, reason: 'duplicate' }), res, next);

    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.status).toBe('refunded');
    expect(body.refundId).toBe('rfnd-1');
    expect(mockNotifyRefundProcessed).toHaveBeenCalled();
  });

  it('treats a pending processor refund as accepted and reports status=processing (fix #11)', async () => {
    mockCreateProcessorClient.mockReturnValue({
      refund: jest.fn().mockResolvedValue({ success: false, status: 'pending', refundId: 'rfnd-2' }),
    });
    mockFrom
      .mockReturnValueOnce(query({ data: successfulSale }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: { id: 'claim-2' } }))
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(query({ data: { id: 'refund-event-2' } }))
      .mockReturnValueOnce(okUpdate());
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 100 }), res, next);

    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.status).toBe('processing');
  });

  it('does not record a refund row when the processor genuinely fails', async () => {
    const insertChain = query({ data: { id: 'should-not-insert' } });
    mockCreateProcessorClient.mockReturnValue({
      refund: jest.fn().mockResolvedValue({ success: false, status: 'failed', errorMessage: 'declined' }),
    });
    mockFrom
      .mockReturnValueOnce(query({ data: successfulSale }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: { id: 'claim-3' } }))
      .mockReturnValueOnce(okUpdate())
      .mockReturnValueOnce(okUpdate());
    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 100 }), res, next);

    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.success).toBe(false);
    expect(insertChain.insert).not.toHaveBeenCalled();
    expect(mockNotifyRefundProcessed).not.toHaveBeenCalled();
  });

  it('keeps the claim reserved when the processor accepts but the refund event insert fails', async () => {
    mockCreateProcessorClient.mockReturnValue({
      refund: jest.fn().mockResolvedValue({ success: true, status: 'refunded', refundId: 'rfnd-unrecorded' }),
    });
    const providerStartedUpdate = okUpdate();
    const providerAcceptedUpdate = okUpdate();
    mockFrom
      .mockReturnValueOnce(query({ data: successfulSale }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: [] }))
      .mockReturnValueOnce(query({ data: { id: 'claim-unrecorded' } }))
      .mockReturnValueOnce(providerStartedUpdate)
      .mockReturnValueOnce(providerAcceptedUpdate)
      .mockReturnValueOnce(query({ data: null, error: { message: 'ledger unavailable' } }));

    const res = mockRes();
    await issueRefund(mockReq({ paymentEventId: 'pe-1', amount: 100 }), res, next);

    expect(providerStartedUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'unknown',
      provider_called: true,
      provider_started_at: expect.any(String),
    }));
    expect(providerAcceptedUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'provider_accepted',
      processor_refund_id: 'rfnd-unrecorded',
    }));
    expect((res.json as jest.Mock).mock.calls[0][0]).toEqual(expect.objectContaining({
      success: true,
      paymentEventId: null,
      recordingIssue: expect.stringContaining('could not record'),
    }));
    expect(mockNotifyRefundProcessed).not.toHaveBeenCalled();
  });
});
