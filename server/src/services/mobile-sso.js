import {createHash} from 'node:crypto';
import {fail} from '../domain/errors.js';
import {sessionResponse} from '../middleware/security.js';
import {centralAuthorizeUrl,centralConfigured,centralEqual,centralExchange,centralIntrospect,centralRandom} from './central-auth.js';

const digest=value=>createHash('sha256').update(value).digest('base64url');
const flowCookie='crew_mobile_sso';
const invalid=()=>fail(400,'MOBILE_SSO_INVALID','The sign-in attempt expired or is invalid. Start again.');
const returnUrl=(attempt,values)=>{const url=new URL('crewask://staff-sso');url.search=new URLSearchParams({...values,state:attempt.appState});return url.toString();};

/** Shared MongoDB store: no process-local codes, provider tokens never enter the deep link. */
export function mobileSso({auth,config,exchange=centralExchange,introspect=centralIntrospect}){
  const repo=auth.repo,now=()=>auth.clock().getTime();
  const ready=()=>{if(!centralConfigured(config))fail(503,'SSO_NOT_CONFIGURED','Central sign-in is not configured.');};
  const browserOrigin=()=>{
    const url=new URL(config.mobileSsoBrowserOrigin||'https://www.crewask.com');
    if(url.protocol!=='https:'||url.origin!==url.href.replace(/\/$/,'')||!config.origins.includes(url.origin))fail(503,'SSO_NOT_CONFIGURED','Mobile browser origin is not configured.');
    return url.origin;
  };
  const portal=req=>{if(req.get('X-Portal')!=='staff')fail(400,'PORTAL_REQUIRED','X-Portal: staff is required.');};
  const validIdentity=async token=>{
    if(typeof token!=='string'||!token)invalid();
    const identity=await introspect(config,token);
    if(!identity.active||!identity.email||!Number.isFinite(identity.exp)||identity.exp*1000<=now())fail(401,'SESSION_EXPIRED','Your unified session ended. Please sign in again.');
    return identity;
  };
  return {
    async start(req,res){
      ready();portal(req);
      const {state,codeChallenge,codeChallengeMethod}=req.body||{};
      if(typeof state!=='string'||!/^[A-Za-z0-9._~-]{16,256}$/.test(state)||typeof codeChallenge!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)||codeChallengeMethod!=='S256')fail(400,'VALIDATION','A random app state and S256 code challenge are required.');
      await auth.limit('mobile-sso-start:'+req.ip,20,600);
      const origin=browserOrigin(),id=centralRandom(),at=now();
      await repo.insert('mobileSsoAttempts',{id,appState:state,challenge:codeChallenge,status:'pending',browserOrigin:origin,expiresAt:new Date(at+600000).toISOString(),cleanupAt:new Date(at+86400000).toISOString()});
      res.json({data:{authorizationUrl:origin+'/api/auth/staff/mobile-sso/browser?attempt='+id}});
    },
    async browser(req,res){
      ready();
      const id=String(req.query.attempt||'');if(!/^[A-Za-z0-9_-]{43}$/.test(id))invalid();
      const result=await repo.transaction(async tx=>{
        const attempt=await tx.get('mobileSsoAttempts',id);if(!attempt)invalid();
        if(attempt.status!=='pending'||Date.parse(attempt.expiresAt)<=now())return {attempt,error:'expired'};
        attempt.status='browser';attempt.oauthState=centralRandom();attempt.providerVerifier=centralRandom();
        return {attempt:await tx.save('mobileSsoAttempts',attempt)};
      });
      if(result.error)return res.redirect(returnUrl(result.attempt,{error:result.error}));
      const a=result.attempt;
      res.cookie(flowCookie,a.oauthState,{httpOnly:true,secure:config.production,sameSite:'lax',path:'/',maxAge:600000});
      res.set('Referrer-Policy','no-referrer');
      res.redirect(centralAuthorizeUrl(config,a.oauthState,a.providerVerifier,false,a.browserOrigin+'/api/auth/staff/sso/callback'));
    },
    async callback(req,res){
      const state=typeof req.query.state==='string'?req.query.state:'';
      if(!/^[A-Za-z0-9_-]{43}$/.test(state))return false;
      const attempt=await repo.findOne('mobileSsoAttempts',{oauthState:state});
      if(!attempt)return false;
      const finish=values=>{res.clearCookie(flowCookie,{path:'/'});res.set('Referrer-Policy','no-referrer');res.redirect(returnUrl(attempt,values));return true;};
      if(!centralEqual(req.cookies[flowCookie],state))return finish({error:'invalid_state'});
      if(attempt.status!=='browser'||Date.parse(attempt.expiresAt)<=now())return finish({error:'expired'});
      if(req.query.error)return finish({error:req.query.error==='access_denied'?'access_denied':'sso_failed'});
      if(typeof req.query.code!=='string'||!req.query.code)return finish({error:'sso_failed'});
      try{
        const token=await exchange(config,req.query.code,attempt.providerVerifier,attempt.browserOrigin+'/api/auth/staff/sso/callback');
        const identity=await validIdentity(token.access_token),code=centralRandom();
        await repo.transaction(async tx=>{
          const current=await tx.get('mobileSsoAttempts',attempt.id);
          if(!current||current.status!=='browser'||Date.parse(current.expiresAt)<=now())invalid();
          const user=await tx.findOne('users',{kind:'staff',normalizedEmail:identity.email.toLowerCase()});
          if(user&&user.status!=='active')fail(403,'ACCOUNT_UNAVAILABLE','Staff access unavailable.');
          Object.assign(current,{status:'ready',codeHash:digest(code),codeExpiresAt:new Date(now()+120000).toISOString(),centralAccessToken:token.access_token,providerVerifier:''});
          await tx.save('mobileSsoAttempts',current);
        });
        return finish({code});
      }catch(error){return finish({error:error.status===403?'access_denied':'sso_failed'});}
    },
    async exchange(req,res){
      ready();portal(req);
      const {code,codeVerifier}=req.body||{};
      if(typeof code!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(code)||typeof codeVerifier!=='string'||!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier))invalid();
      await auth.limit('mobile-sso-exchange:'+req.ip,60,600);
      const attempt=await repo.findOne('mobileSsoAttempts',{codeHash:digest(code)});
      if(!attempt||attempt.status!=='ready'||Date.parse(attempt.codeExpiresAt)<=now()||!centralEqual(attempt.challenge,digest(codeVerifier)))invalid();
      const identity=await validIdentity(attempt.centralAccessToken);
      const value=await repo.transaction(async tx=>{
        const current=await tx.get('mobileSsoAttempts',attempt.id);
        if(!current||current.status!=='ready'||Date.parse(current.codeExpiresAt)<=now())invalid();
        current.status='consumed';current.centralAccessToken='';await tx.save('mobileSsoAttempts',current);
        return auth.centralStaffSession(identity,tx,{centralAccessToken:attempt.centralAccessToken,expiresAt:new Date(identity.exp*1000).toISOString()});
      });
      // This cookie jar gets a new staff session; browser and other device sessions remain intact.
      res.json({data:sessionResponse(res,value,config)});
    }
  };
}
