import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../support/fixtures.js';
import {PrivacyService} from '../../server/src/domain/privacy.js';
const rejected=(fn,code)=>assert.rejects(fn,e=>e.code===code);
const setup=async()=>{const f=await fixture();return {...f,privacy:new PrivacyService(f.domain)};};
const request=f=>f.domain.execute(f.a,'labour.create',f.crew);

test('deletion requires a recent login and leaves other accounts untouched',async()=>{
 const f=await setup();
 await rejected(()=>f.privacy.deleteAccount(f.a),'REAUTHENTICATION_REQUIRED');
 assert.equal((await f.repo.get('users',f.a.id)).status,'active');
});
test('deletion revokes sessions and identities and removes authored personal content atomically',async()=>{
 const f=await setup(),r=await request(f);
 const user=await f.repo.save('users',{...f.a,lastLoginAt:f.clock().toISOString()});
 const login=await f.auth.session(f.repo,user);
 await f.domain.execute(user,'labour.message',{text:'private text'},r.id);
 await f.repo.insert('otpChallenges',{id:'pending-code',portal:'client',destination:user.email,status:'pending'});
 await f.repo.insert('pushSubscriptions',{userId:user.id,endpoint:'https://push.example.test'});
 const result=await f.privacy.deleteAccount(user);
 assert.equal(result.deleted,true);
 await rejected(()=>f.auth.authenticate(login.token,'client'),'SESSION_EXPIRED');
 assert.equal(await f.repo.count('identities',{userId:user.id}),0);
 assert.equal(await f.repo.count('sessions',{userId:user.id}),0);
 assert.equal(await f.repo.count('otpChallenges',{destination:user.email}),0);
 assert.equal(await f.repo.count('pushSubscriptions',{userId:user.id}),0);
 const deleted=await f.repo.get('users',user.id);
 assert.equal(deleted.status,'deleted');assert.equal(deleted.email,'');assert.equal(deleted.name,'Deleted user');
 assert.equal((await f.repo.findOne('messages',{senderId:user.id})).text,'[Message removed following account deletion]');
 assert.equal((await f.repo.get('users',f.b.id)).status,'active');
 assert.equal((await f.repo.get('companies',f.ca.id)).name,f.ca.name);
 assert.equal((await f.repo.get('labour',r._id)).contactPhone,'');
});
test('deletion transaction rolls back when scrubbing fails',async()=>{
 const f=await setup(),user=await f.repo.save('users',{...f.a,lastLoginAt:f.clock().toISOString()});
 const transaction=f.repo.transaction.bind(f.repo);
 f.repo.transaction=fn=>transaction(tx=>{const save=tx.save.bind(tx);tx.save=(name,value)=>{if(name==='users')throw new Error('Storage failure');return save(name,value);};return fn(tx);});
 await assert.rejects(()=>f.privacy.deleteAccount(user),/Storage failure/);
 assert.ok(await f.repo.get('identities','email:'+user.email));
 assert.equal((await f.repo.get('users',user.id)).status,'active');
});
test('report access rejects another company and unpublished profiles; repeat reports return same id',async()=>{
 const f=await setup(),r=await request(f);
 await f.domain.execute(f.a,'labour.message',{text:'Sample message'},r.id);
 const m=await f.repo.findOne('messages',{requestId:r._id});
 const body={contentType:'message',contentId:m.id,reason:'privacy'};
 await rejected(()=>f.privacy.report(f.b,body),'NOT_FOUND');
 const first=await f.privacy.report(f.a,body),second=await f.privacy.report(f.a,body);
 assert.equal(first.id,second.id);assert.equal(await f.repo.count('contentReports'),1);
 const j=await f.domain.execute(f.a,'job.create',f.job);
 const p=await f.repo.insert('profiles',{jobId:j._id,companyId:f.ca.id,published:false,name:'Draft'});
 await rejected(()=>f.privacy.report(f.a,{...body,contentType:'profile',contentId:p.id}),'NOT_FOUND');
});
test('request chat blocking is enforced for both roles and survives a new service instance',async()=>{
 const f=await setup(),r=await request(f);
 await rejected(()=>f.privacy.block(f.b,r.id,true),'NOT_FOUND');
 await f.privacy.block(f.a,r.id,true);
 for(const user of [f.a,f.staff])await rejected(()=>f.domain.execute(user,'labour.message',{text:'blocked'},r.id),'CHAT_BLOCKED');
 assert.equal((await new PrivacyService(f.domain).blockStatus(f.a,r.id)).blocked,true);
 assert.equal((await f.domain.listMessages(f.a,r.id)).items.length,0);
 assert.equal((await f.domain.getRecord(f.a,'labour',r.id)).record.messages.length,0);
 await f.privacy.block(f.a,r.id,false);
 await f.domain.execute(f.staff,'labour.message',{text:'permitted'},r.id);
 assert.ok((await f.domain.listMessages(f.a,r.id)).items.some(m=>m.text==='permitted'));
});
test('only independent staff can moderate and hidden content disappears from list and details',async()=>{
 const f=await setup(),r=await request(f);
 await f.domain.execute(f.a,'labour.message',{text:'Sample message'},r.id);
 const m=await f.repo.findOne('messages',{requestId:r._id});
 const report=await f.privacy.report(f.a,{contentType:'message',contentId:m.id,reason:'spam'});
 const row=await f.repo.get('contentReports',report.id);
 await rejected(()=>f.privacy.reports(f.a),'STAFF_ONLY');
 await rejected(()=>f.privacy.resolve(f.a,row.id,{version:row.version,action:'hide',resolution:'Reviewed content'}),'STAFF_ONLY');
 await f.privacy.resolve(f.staff,row.id,{version:row.version,action:'hide',resolution:'Removed after review'});
 assert.equal((await f.domain.listMessages(f.a,r.id)).items.some(x=>x.id===m.id),false);
 assert.equal((await f.domain.getRecord(f.a,'labour',r.id)).record.messages.some(x=>x.id===m.id),false);
});
