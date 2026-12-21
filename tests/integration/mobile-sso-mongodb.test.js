import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {createHash,randomUUID} from 'node:crypto';
import {MongoRepository,initializeDatabase} from '../../server/src/repositories/mongo.js';
import {CrewDeskService} from '../../server/src/domain/service.js';
import {AuthService} from '../../server/src/domain/auth.js';
import {mobileSso} from '../../server/src/services/mobile-sso.js';

test('Mongo mobile code consumption and session issuance are atomic across independent backend instances',{timeout:60000},async()=>{
  const uri=process.env.TEST_MONGODB_URI;
  assert.ok(uri,'TEST_MONGODB_URI must point to a dedicated test deployment');
  const dbName='cdm_'+randomUUID().replaceAll('-','').slice(0,16);
  try{
    await mongoose.connect(uri,{dbName,autoIndex:false,serverSelectionTimeoutMS:10000});
    await initializeDatabase();
    const config={production:true,origin:'https://www.crewask.com',origins:['https://www.crewask.com'],centralAuthIssuer:'https://fixture.example',centralAuthClientId:'crew-ask',centralAuthClientSecret:'fixture',centralAuthRedirectUri:'https://www.crewask.com/api/auth/staff/sso/callback'};
    const build=()=>{const repo=new MongoRepository(),domain=new CrewDeskService(repo),auth=new AuthService(repo,domain,{secret:'s'.repeat(64)});return {repo,auth,service:mobileSso({auth,config,exchange:async()=>({access_token:'private-fixture-token'}),introspect:async()=>({active:true,email:'staff@example.test',name:'Fixture',exp:Math.floor(Date.now()/1000)+3600})})};};
    const one=build(),two=build(),verifier='v'.repeat(64),challenge=createHash('sha256').update(verifier).digest('base64url');
    const response=()=>({headers:{},cookie(name,value){this.headers[name]=value;},clearCookie(){},set(){},json(value){this.body=value;},redirect(value){this.location=value;}});
    const req=body=>({body,ip:'fixture',get:name=>name==='X-Portal'?'staff':undefined});
    let r=response();await one.service.start(req({state:'fixture-app-state-12345',codeChallenge:challenge,codeChallengeMethod:'S256'}),r);
    const attempt=new URL(r.body.data.authorizationUrl).searchParams.get('attempt');
    r=response();await two.service.browser({query:{attempt}},r);
    const state=new URL(r.location).searchParams.get('state'),cookies=r.headers;
    r=response();await one.service.callback({query:{state,code:'approved'},cookies},r);
    const code=new URL(r.location).searchParams.get('code');assert.ok(code);
    const results=await Promise.allSettled(Array.from({length:8},(_,i)=>(i%2?one:two).service.exchange(req({code,codeVerifier:verifier}),response())));
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(await one.repo.count('sessions',{}),1);
    assert.equal((await one.repo.get('mobileSsoAttempts',attempt)).status,'consumed');
  }finally{
    if(mongoose.connection.readyState===1)await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
