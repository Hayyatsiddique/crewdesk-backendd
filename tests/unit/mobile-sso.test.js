import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import request from 'supertest';
import pino from 'pino';
import {fixture} from '../support/fixtures.js';
import {createApp} from '../../server/src/app.js';
import {csrfSecurity,cookieName} from '../../server/src/middleware/security.js';

const verifier='v'.repeat(64),challenge=createHash('sha256').update(verifier).digest('base64url');
const origin='https://www.crewask.com',appState='original-app-state-123456789';
async function setup(t){
  const f=await fixture(),config={production:true,origin,origins:[origin],trustProxy:0,secret:'s'.repeat(64),centralAuthIssuer:'https://central.example',centralAuthClientId:'crew-ask',centralAuthClientSecret:'fixture-secret',centralAuthRedirectUri:origin+'/api/auth/staff/sso/callback',centralAuthLegacyFallback:true};
  let active=true;
  const fetch=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{
    assert.ok(String(url).startsWith(config.centralAuthIssuer));
    const body=new URLSearchParams(options.body);
    if(String(url).endsWith('/token')){
      assert.equal(body.get('redirect_uri'),config.centralAuthRedirectUri);
      if(body.get('code')==='denied')return {ok:false,status:403,json:async()=>({error:'access_denied'})};
      return {ok:true,json:async()=>({access_token:'provider-token-private',email:f.staff.email,name:'Staff',expires_in:3600})};
    }
    if(String(url).endsWith('/revoke')){active=false;return {ok:true,json:async()=>({})};}
    return {ok:true,json:async()=>({active,email:f.staff.email,name:'Staff',exp:Math.floor(f.clock().getTime()/1000)+3600})};
  };
  t.after(()=>{globalThis.fetch=fetch;});
  const app=createApp({domain:f.domain,auth:f.auth,config,logger:pino({level:'silent'}),csrf:csrfSecurity(config)});
  function jar(){
    const cookies=new Map();let csrf;
    return {
      cookies,
      async call(method,path,body,staff=true){
        let q=request(app)[method](path).set('Host','myuniversallanguages.com:5000').set('Cookie',[...cookies].map(([k,v])=>k+'='+v).join('; '));
        if(staff)q=q.set('X-Portal','staff');
        if(csrf)q=q.set('X-CSRF-Token',csrf);
        if(body)q=q.send(body);
        const r=await q;
        for(const line of r.headers['set-cookie']||[]){const pair=line.split(';')[0],at=pair.indexOf('=');cookies.set(pair.slice(0,at),pair.slice(at+1));}
        if(path==='/api/auth/csrf')csrf=r.body.data.csrfToken;
        return r;
      }
    };
  }
  const native=jar(),browser=jar();await native.call('get','/api/auth/csrf');
  async function begin(){
    const start=await native.call('post','/api/auth/staff/mobile-sso/start',{state:appState,codeChallenge:challenge,codeChallengeMethod:'S256'});
    assert.equal(start.status,200);
    const url=new URL(start.body.data.authorizationUrl);assert.equal(url.origin,origin);
    const r=await browser.call('get',url.pathname+url.search);
    assert.equal(r.status,302);const authorization=new URL(r.headers.location);
    assert.notEqual(authorization.searchParams.get('state'),appState);
    return {authorization,callback:'/api/auth/staff/sso/callback?state='+authorization.searchParams.get('state')};
  }
  async function complete(providerCode='approved'){
    const flow=await begin();const callback=await browser.call('get',flow.callback+'&code='+providerCode);
    assert.equal(callback.status,302);const deep=new URL(callback.headers.location);
    assert.equal(deep.protocol,'crewask:');assert.equal(deep.hostname,'staff-sso');assert.equal(deep.searchParams.get('state'),appState);
    assert.equal(browser.cookies.has(cookieName('staff',true)),false);
    return {deep,flow};
  }
  return {...f,app,config,native,browser,begin,complete,revoke(){active=false;}};
}
const exchange=(f,code,codeVerifier=verifier)=>f.native.call('post','/api/auth/staff/mobile-sso/exchange',{code,codeVerifier});

test('mobile SSO issues a distinct secure staff session in the native cookie jar, with live revocation',async t=>{
  const f=await setup(t),previous=await f.auth.session(f.repo,f.staff),{deep}=await f.complete();
  assert.deepEqual([...deep.searchParams.keys()].sort(),['code','state']);
  const r=await exchange(f,deep.searchParams.get('code'));assert.equal(r.status,200);assert.equal(r.body.data.user.kind,'staff');
  assert.ok(r.headers['set-cookie'].some(c=>c.startsWith('__Host-cd_staff=')&&c.includes('Secure')&&c.includes('HttpOnly')));
  assert.equal(f.native.cookies.has('crew_central_sso'),false);
  assert.equal((await f.native.call('get','/api/auth/me')).body.data.user.id,f.staff.id);
  assert.equal((await f.native.call('get','/api/staff/dashboard')).status,200);
  assert.equal((await f.auth.authenticate(previous.token,'staff')).user.id,f.staff.id);
  assert.ok(Date.parse(r.body.data.expiresAt)<=f.clock().getTime()+3600000);
  assert.equal(JSON.stringify(r.body).includes('provider-token-private'),false);
  f.revoke();assert.equal((await f.native.call('get','/api/auth/me')).status,401);
});

test('mobile SSO rejects wrong verifiers, reuse, and concurrent exchanges allow only one session',async t=>{
  const f=await setup(t),{deep}=await f.complete(),code=deep.searchParams.get('code');
  assert.equal((await exchange(f,code,'x'.repeat(64))).status,400);
  const results=await Promise.all(Array.from({length:6},()=>exchange(f,code)));
  assert.equal(results.filter(r=>r.status===200).length,1);
  assert.equal(await f.repo.count('sessions',{}),1);
  assert.equal((await exchange(f,code)).status,400);
});

test('mobile SSO denies expired attempts, expired codes, disabled staff and revoked central grants',async t=>{
  const f=await setup(t),flow=await f.begin();f.advance(600001);
  const expired=await f.browser.call('get',flow.callback+'&code=approved');
  assert.equal(new URL(expired.headers.location).searchParams.get('error'),'expired');
  let done=await f.complete();f.advance(120001);assert.equal((await exchange(f,done.deep.searchParams.get('code'))).status,400);
  const denied=await f.complete('denied');assert.equal(denied.deep.searchParams.get('error'),'access_denied');
  done=await f.complete();f.revoke();assert.equal((await exchange(f,done.deep.searchParams.get('code'))).status,401);
  assert.equal(await f.repo.count('sessions',{}),0);
});

test('mobile endpoints require staff portal and CSRF, and callback checks the browser-bound OAuth state',async t=>{
  const f=await setup(t),body={state:appState,codeChallenge:challenge,codeChallengeMethod:'S256'};
  assert.equal((await request(f.app).post('/api/auth/staff/mobile-sso/start').set('X-Portal','staff').send(body)).status,403);
  assert.equal((await f.native.call('post','/api/auth/staff/mobile-sso/start',body,false)).status,403);
  const {authorization,callback}=await f.begin();
  f.browser.cookies.clear();
  const r=await f.browser.call('get',callback+'&code=approved');
  assert.equal(new URL(r.headers.location).searchParams.get('error'),'invalid_state');
  assert.notEqual(authorization.searchParams.get('code_challenge'),challenge);
  assert.equal(await f.repo.count('sessions',{}),0);
});

test('existing web SSO still returns a browser session on its existing callback',async t=>{
  const f=await setup(t),start=await f.browser.call('get','/api/auth/staff/sso/start');
  const url=new URL(start.headers.location);
  const r=await f.browser.call('get','/api/auth/staff/sso/callback?state='+url.searchParams.get('state')+'&code=approved');
  assert.equal(r.headers.location,origin+'/staff');assert.ok(f.browser.cookies.has('__Host-cd_staff'));
  assert.equal((await f.browser.call('get','/api/auth/me')).status,200);
});


test('disabled staff cannot get a mobile code or exchange a previously issued code',async t=>{
  const f=await setup(t),done=await f.complete();
  const staff=await f.repo.get('users',f.staff.id);staff.status='disabled';await f.repo.save('users',staff);
  assert.equal((await exchange(f,done.deep.searchParams.get('code'))).status,403);
  const denied=await f.complete();assert.equal(denied.deep.searchParams.get('error'),'access_denied');
  assert.equal(await f.repo.count('sessions',{}),0);
});

test('a code issued near the attempt deadline remains valid for its own 120-second lifetime',async t=>{
  const f=await setup(t),flow=await f.begin();f.advance(590000);
  const r=await f.browser.call('get',flow.callback+'&code=approved');
  const code=new URL(r.headers.location).searchParams.get('code');f.advance(110000);
  assert.equal((await exchange(f,code)).status,200);
});

test('failed session creation rolls back code consumption and mobile expiry is enforced',async t=>{
  const f=await setup(t),{deep}=await f.complete(),code=deep.searchParams.get('code');
  const create=f.auth.centralStaffSession;
  f.auth.centralStaffSession=async()=>{throw new Error('Fixture failure');};
  assert.equal((await exchange(f,code)).status,500);
  assert.equal((await f.repo.findOne('mobileSsoAttempts',{status:'ready'})).centralAccessToken,'provider-token-private');
  f.auth.centralStaffSession=create;
  assert.equal((await exchange(f,code)).status,200);
  f.advance(3600001);assert.equal((await f.native.call('get','/api/auth/me')).status,401);
});

test('mobile browser handoff preserves an independently started web SSO flow',async t=>{
  const f=await setup(t),web=await f.browser.call('get','/api/auth/staff/sso/start');
  const state=new URL(web.headers.location).searchParams.get('state');
  const {deep}=await f.complete();assert.ok(deep.searchParams.get('code'));
  const r=await f.browser.call('get','/api/auth/staff/sso/callback?state='+state+'&code=approved');
  assert.equal(r.headers.location,origin+'/staff');assert.ok(f.browser.cookies.has('__Host-cd_staff'));
});
