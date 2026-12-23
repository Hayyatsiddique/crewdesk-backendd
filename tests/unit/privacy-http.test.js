import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import pino from 'pino';
import {fixture} from '../support/fixtures.js';
import {createApp} from '../../server/src/app.js';
import {csrfSecurity} from '../../server/src/middleware/security.js';

async function setup(){
 const f=await fixture(),config={production:false,origin:'https://crew.example.test',origins:['https://crew.example.test'],trustProxy:0,secret:'s'.repeat(64),centralAuthLegacyFallback:true};
 const app=createApp({domain:f.domain,auth:f.auth,config,csrf:csrfSecurity(config),logger:pino({level:'silent'})});
 const user=await f.repo.save('users',{...f.a,lastLoginAt:f.clock().toISOString()}),session=await f.auth.session(f.repo,user);
 const csrf=await request(app).get('/api/auth/csrf');
 const cookies=['cd_client='+session.token,...csrf.headers['set-cookie'].map(c=>c.split(';')[0])];
 return {...f,app,user,cookies,csrf:csrf.body.data.csrfToken};
}

test('HTTP account deletion requires CSRF, rejects target injection, clears cookies and invalidates session',async()=>{
 const f=await setup();
 let r=await request(f.app).post('/api/auth/account-deletion').set('Cookie',f.cookies).send({confirm:true});
 assert.equal(r.status,403);
 r=await request(f.app).post('/api/auth/account-deletion').set('Cookie',f.cookies).set('X-CSRF-Token',f.csrf).send({confirm:true,userId:f.b.id});
 assert.equal(r.status,400);
 r=await request(f.app).post('/api/auth/account-deletion').set('Cookie',f.cookies).set('X-CSRF-Token',f.csrf).send({confirm:true});
 assert.equal(r.status,200);assert.equal(r.body.data.deleted,true);
 assert.ok(r.headers['set-cookie'].some(c=>c.startsWith('cd_client=;')));
 r=await request(f.app).get('/api/auth/me').set('Cookie',f.cookies);
 assert.equal(r.status,401);
 assert.equal((await f.repo.get('users',f.b.id)).status,'active');
});

test('HTTP reports and blocks validate inputs, enforce tenant scope and restrict moderation to staff',async()=>{
 const f=await setup(),record=await f.domain.execute(f.user,'labour.create',f.crew);
 await f.domain.execute(f.user,'labour.message',{text:'Sample message'},record.id);
 const m=await f.repo.findOne('messages',{requestId:record._id});
 const post=(path,body)=>request(f.app).post('/api/client/'+path).set('Cookie',f.cookies).set('X-CSRF-Token',f.csrf).send(body);
 let r=await post('content-reports',{contentType:'message',contentId:m.id,reason:'privacy'});
 assert.equal(r.status,200);assert.equal(r.body.data.status,'open');
 r=await post('content-reports',{contentType:'message',contentId:m.id,reason:'invalid'});assert.equal(r.status,400);
 r=await post('labour/'+record.id+'/chat-block',{blocked:true});assert.equal(r.status,200);
 r=await request(f.app).get('/api/client/labour/'+record.id+'/chat-block').set('Cookie',f.cookies);assert.equal(r.body.data.chatUnavailable,true);
 r=await post('labour/'+record.id+'/messages',{text:'Must be rejected'});assert.equal(r.status,403);assert.equal(r.body.error.code,'CHAT_BLOCKED');
 r=await request(f.app).get('/api/staff/content-reports').set('X-Portal','staff').set('Cookie',f.cookies);assert.equal(r.status,401);
});
