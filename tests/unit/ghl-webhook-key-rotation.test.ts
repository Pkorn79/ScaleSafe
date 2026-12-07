import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { GHL_PUBLIC_KEYS, verifyGhlWebhookRequest } from '../../src/middleware/ghlWebhookSignature';

jest.mock('../../src/controllers/webhook.controller', () => ({webhookController:{
  ghlUnified:jest.fn((_req,res)=>res.status(204).end()),
  ghlPayment:jest.fn((_req,res)=>res.status(204).end()),
  ghlActivity:jest.fn((_req,res)=>res.status(204).end()),
  ghlCourseActivity:jest.fn(),ghlForms:jest.fn(),external:jest.fn(),
}}));
jest.mock('../../src/controllers/trigger.controller', () => ({triggerController:{
  handleSubscription:jest.fn((_req,res)=>res.status(204).end()),
}}));
import webhookRouter from '../../src/routes/webhook.routes';

const publishedKeys = [
  'MCowBQYDK2VwAyEAzhX2Zu2n99HuGVhwjXS13e9gkypdaI/p6YN8XLpFLOY=',
  'MCowBQYDK2VwAyEAi2HR1srL4o18O8BRa7gVJY7G7bupbN3H9AwJrHCDiOg=',
];
const pairs = [crypto.generateKeyPairSync('ed25519'),crypto.generateKeyPairSync('ed25519')];
const realVerify = crypto.verify.bind(crypto);
const rawBody = Buffer.from('{ "type": "RotationTest", "note": "exact raw bytes" }\n');
const req = (signature:string, raw=rawBody) => ({headers:{'x-ghl-signature':signature},
  rawBody:raw,body:JSON.parse(raw.toString()),path:'/ghl/payment'} as any);

// HighLevel's private keys are unavailable. Exercise real Ed25519 verification
// with two local keypairs, mapping each pinned provider key to its test public key.
function useTestKeys() {
  return jest.spyOn(crypto,'verify').mockImplementation(((algorithm:any,data:any,key:any,signature:any)=>{
    const index=GHL_PUBLIC_KEYS.indexOf(key);
    if(index<0)throw new Error('Unexpected verification key');
    return realVerify(algorithm,data,pairs[index].publicKey,signature);
  }) as any);
}

afterEach(()=>jest.restoreAllMocks());

test('pins exactly both published Ed25519 public keys',()=>{
  expect(GHL_PUBLIC_KEYS).toHaveLength(2);
  expect(Object.isFrozen(GHL_PUBLIC_KEYS)).toBe(true);
  GHL_PUBLIC_KEYS.forEach((key,index)=>{
    const parsed=crypto.createPublicKey(key);
    expect(parsed.asymmetricKeyType).toBe('ed25519');
    expect(parsed.export({format:'der',type:'spki'}).toString('base64')).toBe(publishedKeys[index]);
  });
});

test.each([0,1])('valid signature from key %s passes real verification with unchanged raw bytes',index=>{
  const verify=useTestKeys();
  const signature=crypto.sign(null,rawBody,pairs[index].privateKey).toString('base64');
  expect(verifyGhlWebhookRequest(req(signature))).toEqual({ok:true,algorithm:'ed25519'});
  expect(verify).toHaveBeenCalledTimes(index+1);
  expect(verifyGhlWebhookRequest(req(signature,Buffer.from(JSON.stringify(JSON.parse(rawBody.toString())))))).toMatchObject({ok:false});
});

test('an exception for one key still tries the other',()=>{
  const verify=useTestKeys();
  verify.mockImplementationOnce(()=>{throw new Error('bad key');});
  const signature=crypto.sign(null,rawBody,pairs[1].privateKey).toString('base64');
  expect(verifyGhlWebhookRequest(req(signature)).ok).toBe(true);
  expect(verify).toHaveBeenCalledTimes(2);
});

test('actual provider keys reject signatures from an unrelated signer',()=>{
  const signature=crypto.sign(null,rawBody,pairs[0].privateKey).toString('base64');
  expect(verifyGhlWebhookRequest(req(signature))).toMatchObject({ok:false,algorithm:'ed25519'});
});

test('invalid Ed25519 cannot fall back to RSA or the trigger secret',()=>{
  const rsa=jest.spyOn(crypto,'createVerify');
  const r=req('malformed');
  r.headers['x-wh-signature']='anything';
  r.headers['x-scalesafe-trigger-secret']='anything';
  expect(verifyGhlWebhookRequest(r)).toMatchObject({ok:false,algorithm:'ed25519'});
  expect(rsa).not.toHaveBeenCalled();
});

describe('actual GHL routes keep signature enforcement during rotation',()=>{
  const app=express();
  app.use(express.json({verify:(req,_res,body)=>{(req as any).rawBody=Buffer.from(body);}}));
  app.use('/webhooks',webhookRouter);
  const paths=['/ghl','/ghl/payment','/ghl/activity','/ghl/triggers'];
  test.each(paths)('%s accepts either signed key and rejects altered/unknown signatures',async path=>{
    useTestKeys();
    for(const index of [0,1]){
      const signature=crypto.sign(null,rawBody,pairs[index].privateKey).toString('base64');
      await request(app).post('/webhooks'+path).set('Content-Type','application/json')
        .set('X-GHL-Signature',signature).send(rawBody.toString()).expect(204);
      await request(app).post('/webhooks'+path).set('Content-Type','application/json')
        .set('X-GHL-Signature',signature).send(rawBody.toString().replace('exact','altered')).expect(401);
    }
    const stranger=crypto.generateKeyPairSync('ed25519');
    await request(app).post('/webhooks'+path).set('Content-Type','application/json')
      .set('X-GHL-Signature',crypto.sign(null,rawBody,stranger.privateKey).toString('base64'))
      .send(rawBody.toString()).expect(401);
    await request(app).post('/webhooks'+path).send({type:'RotationTest'}).expect(401);
  });
});
