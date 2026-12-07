const mockFrom = jest.fn();
const mockVerify = jest.fn();
const mockResolve = jest.fn();
const mockSuccess = jest.fn();
jest.mock('../../src/clients/supabase.client', () => ({getSupabase:()=>({from:mockFrom})}));
jest.mock('../../src/services/processor.factory', () => ({
  resolveProcessor:(...args:any[])=>mockResolve(...args),
  createProcessorClient:()=>({verifyTransaction:mockVerify}),
}));
jest.mock('../../src/services/recurring-payment.service', () => ({
  handleRecurringPaymentSuccess:(...args:any[])=>mockSuccess(...args),
}));
import {nmiRecurringRepairService} from '../../src/services/nmi-recurring-repair.service';

const params={locationId:'loc',merchantId:'merchant',subscriptionId:'sub',transactionId:'tx'};
const enrollment={id:'enrollment',merchant_id:'merchant',location_id:'loc',processor_type:'nmi',
  processor_config_id:'config',processor_subscription_id:'sub',payments_made:2};
const verified={success:true,status:'settled',actionSucceeded:true,amount:10000,transactionId:'tx',
  processorId:'provider',source:'recurring',action:'sale'};
const chains:any[]=[];
let existing:any;
let lookupError:any;
let enrollmentFound:any;
beforeEach(()=>{
  jest.clearAllMocks();chains.length=0;existing=null;lookupError=null;enrollmentFound=enrollment;
  mockResolve.mockResolvedValue({config:{id:'config',nmi_processor_id:null}});
  mockVerify.mockResolvedValue(verified);
  mockSuccess.mockResolvedValue({paymentEventId:'payment',newPaymentsMade:3,isFinal:true});
  mockFrom.mockImplementation((table:string)=>{
    const result=table==='enrollments'?{data:enrollmentFound,error:null}
      :table==='payment_events'?{data:existing,error:lookupError}:{data:null,error:null};
    const q:any={};
    for(const method of ['select','eq','limit','insert'])q[method]=jest.fn(()=>q);
    q.single=q.maybeSingle=()=>Promise.resolve(result);
    q.then=(resolve:any)=>resolve(result);chains.push({table,q});return q;
  });
});
test('repairs an unpinned bound transaction using exact subscription filters without customer messaging',async()=>{
  const result=await nmiRecurringRepairService.repairMissedPayment(params);
  expect(result).toEqual(expect.objectContaining({repaired:true,isFinal:true}));
  expect(mockVerify).toHaveBeenCalledWith('tx',{subscriptionId:'sub',source:'recurring',action:'sale'});
  expect(mockSuccess).toHaveBeenCalledWith(expect.objectContaining({source:'nmi_history_sync',processorConfigId:'config'}));
  for(const {q} of chains.slice(0,2)){
    expect(q.eq).toHaveBeenCalledWith('location_id','loc');
    expect(q.eq).toHaveBeenCalledWith('merchant_id','merchant');
  }
});
test.each([
  {processorId:'other'}, {processorId:undefined}, {transactionId:'other'},
  {source:'manual'}, {action:'refund'}, {subscriptionId:'other'},
  {status:'failed',actionSucceeded:false},
])('rejects mismatched or non-approved results: %j',async change=>{
  mockResolve.mockResolvedValue({config:{id:'config',nmi_processor_id:'provider'}});
  mockVerify.mockResolvedValue({...verified,...change});
  await expect(nmiRecurringRepairService.repairMissedPayment(params)).rejects.toThrow('could not be verified');
  expect(mockSuccess).not.toHaveBeenCalled();
});
test('duplicate repair neither verifies nor applies the payment again',async()=>{
  existing={id:'payment'};
  expect(await nmiRecurringRepairService.repairMissedPayment(params)).toEqual(expect.objectContaining({duplicate:true,repaired:false}));
  expect(mockVerify).not.toHaveBeenCalled();expect(mockSuccess).not.toHaveBeenCalled();
});
test('ledger lookup failure cannot cause a blind repair',async()=>{
  lookupError={message:'database unavailable'};
  await expect(nmiRecurringRepairService.repairMissedPayment(params)).rejects.toEqual(lookupError);
  expect(mockVerify).not.toHaveBeenCalled();expect(mockSuccess).not.toHaveBeenCalled();
});
test('missing tenant-bound enrollment cannot resolve another processor',async()=>{
  enrollmentFound=null;
  await expect(nmiRecurringRepairService.repairMissedPayment(params)).rejects.toThrow('No ScaleSafe enrollment');
  expect(mockResolve).not.toHaveBeenCalled();expect(mockSuccess).not.toHaveBeenCalled();
});
