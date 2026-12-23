import {fail} from './errors.js';
import {pageInput} from './validation.js';

/** Privacy mutations share the same user/request fences as normal commands. */
export class PrivacyService {
  constructor(domain) { this.domain=domain; this.repo=domain.repo; }
  async mutation(actor,fn) {
    return this.repo.transaction(async tx=>{
      const u=await this.domain.current(tx,actor);
      await tx.fence('users',u.id);
      return fn(tx,u);
    });
  }
  async accessibleContent(tx,u,type,id) {
    const row=await tx.get(type==='message'?'messages':'profiles',id);
    if(!row)fail(404,'NOT_FOUND','Content not found.');
    await this.domain.record(tx,u,type==='message'?'labour':'jobs',type==='message'?row.requestId:row.jobId);
    if(type==='profile'&&u.kind!=='staff'&&!row.published)fail(404,'NOT_FOUND','Content not found.');
    return row;
  }
  report(actor,b) {
    return this.mutation(actor,async(tx,u)=>{
      const row=await this.accessibleContent(tx,u,b.contentType,b.contentId);
      const existing=await tx.findOne('contentReports',{reporterId:u.id,contentType:b.contentType,contentId:row.id,status:'open'});
      if(existing)return {id:existing.id,status:existing.status};
      const report=await tx.insert('contentReports',{reporterId:u.id,companyId:row.companyId,contentType:b.contentType,contentId:row.id,reason:b.reason,details:b.details||'',status:'open',resolution:'',resolvedBy:null,resolvedAt:null});
      await this.domain.audit(tx,u,'content.reported','A content report requires moderation.',null,report.id);
      return {id:report.id,status:report.status};
    });
  }
  block(actor,id,active) {
    return this.mutation(actor,async(tx,u)=>{
      const r=await this.domain.record(tx,u,'labour',id);
      await tx.fence('labour',r.id);
      const key=u.id+':'+r.id,old=await tx.get('chatBlocks',key);
      const fields={ownerId:u.id,requestId:r.id,companyId:r.companyId,active};
      const row=old?await tx.save('chatBlocks',{...old,...fields}):await tx.insert('chatBlocks',{id:key,...fields});
      await this.domain.audit(tx,u,'chat.block_changed','Request chat preferences updated.',r.companyId,r.referenceNumber);
      return {requestId:r.referenceNumber,blocked:row.active};
    });
  }
  async blockStatus(u,id) {
    const r=await this.domain.record(this.repo,u,'labour',id);
    const mine=await this.repo.findOne('chatBlocks',{ownerId:u.id,requestId:r.id,active:true});
    return {requestId:r.referenceNumber,blocked:Boolean(mine),chatUnavailable:Boolean(await this.repo.findOne('chatBlocks',{requestId:r.id,active:true}))};
  }
  async reports(u,query={}) {
    this.domain.staff(u);
    const {page,limit}=pageInput(query),status=query.status||'open';
    const q=status==='all'?{}:{status:status==='resolved'?'resolved':'open'};
    const [items,total]=await Promise.all([this.repo.list('contentReports',q,{limit,skip:(page-1)*limit}),this.repo.count('contentReports',q)]);
    return {items,pagination:{page,limit,total,pages:Math.max(1,Math.ceil(total/limit))}};
  }
  resolve(actor,id,b) {
    return this.mutation(actor,async(tx,u)=>{
      this.domain.staff(u);
      const report=await tx.get('contentReports',id);
      if(!report)fail(404,'NOT_FOUND','Report not found.');
      if(report.version!==b.version)fail(409,'STALE_VERSION','Refresh the report.');
      if(report.status!=='open')fail(409,'REPORT_RESOLVED','This report is already resolved.');
      const row=await tx.get(report.contentType==='message'?'messages':'profiles',report.contentId);
      if(report.reporterId===u.id||(report.contentType==='message'&&row?.senderId===u.id))fail(403,'INDEPENDENT_MODERATOR_REQUIRED','Another staff member must resolve this report.');
      if(b.action==='hide'&&row){
        await tx.save(report.contentType==='message'?'messages':'profiles',{...row,moderationHidden:true});
      }
      const saved=await tx.save('contentReports',{...report,status:'resolved',resolution:b.resolution,resolvedBy:u.id,resolvedAt:this.domain.now()});
      await this.domain.audit(tx,u,'content.report_resolved','Content report reviewed.',report.companyId,report.id);
      return {id:saved.id,status:saved.status,version:saved.version};
    });
  }
  deleteAccount(actor) {
    return this.mutation(actor,async(tx,u)=>{
      this.domain.client(u);
      // Fresh OTP login is required before this irreversible action.
      if(!u.lastLoginAt||Date.parse(u.lastLoginAt)<this.domain.clock().getTime()-15*60*1000)fail(403,'REAUTHENTICATION_REQUIRED','Sign in again, then confirm account deletion within 15 minutes.');
      const identities=await tx.list('identities',{userId:u.id},{limit:0});
      const destinations=[...new Set([u.email,u.phone,u.normalizedEmail,u.normalizedPhone,...(u.emailAliases||[]),...(u.phoneAliases||[]),...identities.map(i=>i.destination)].filter(Boolean))];
      const names=[u.name,...destinations].filter(x=>x&&x.length>=3);
      const redact=text=>names.reduce((s,value)=>s.split(value).join('[removed]'),String(text||''));
      // Remove authored free text entirely; never keep copies in audit metadata.
      await tx.updateMany('messages',{senderId:u.id},{senderName:'Deleted user',text:'[Message removed following account deletion]'});
      await tx.updateMany('events',{actorId:u.id},{actorId:null,text:'Personal activity removed following account deletion.',metadata:{}});
      await tx.updateMany('contentReports',{reporterId:u.id},{reporterId:null,details:''});
      for(const kind of ['labour','jobs']) {
        const rows=await tx.list(kind,{accountId:u.id},{limit:0});
        for(const row of rows){
          const changes={...row};
          for(const field of ['notes','description','internalNotes'])if(field in changes)changes[field]=redact(changes[field]);
          if(kind==='labour'){
            changes.contactName='';changes.contactPhone='';
            if(changes.site)changes.site={...changes.site,contactName:'',contactPhone:'',notes:redact(changes.site.notes)};
            for(const field of ['pendingChange','pendingCancel'])if(changes[field])changes[field]={...changes[field],reason:'[removed]',requestedBy:''};
          }
          await tx.save(kind,changes);
        }
      }
      // Clear structured shared business contacts only on an exact personal match.
      if(u.companyId){
        const company=await tx.get('companies',u.companyId);
        if(company){
          const clean={...company};
          if(destinations.includes(clean.email))clean.email='';
          if(destinations.includes(clean.phone))clean.phone='';
          if(clean.billingContact&&(destinations.includes(clean.billingContact.email)||destinations.includes(clean.billingContact.phone)))clean.billingContact={name:'',email:'',phone:''};
          await tx.save('companies',clean);
        }
        for(const site of await tx.list('worksites',{companyId:u.companyId},{limit:0})){
          if(destinations.includes(site.contactPhone)||site.contactName===u.name)await tx.save('worksites',{...site,contactName:'',contactPhone:'',notes:redact(site.notes)});
        }
      }
      for(const kind of ['sessions','identities','pushSubscriptions','receipts','readCursors','chatBlocks'])await tx.removeWhere(kind,{[kind==='chatBlocks'?'ownerId':'userId']:u.id});
      if(destinations.length)await tx.removeWhere('otpChallenges',{portal:'client',destination:{$in:destinations}});
      await tx.save('users',{...u,name:'Deleted user',email:'',phone:'',normalizedEmail:'',normalizedPhone:'',emailAliases:[],phoneAliases:[],unverifiedEmail:'',unverifiedPhone:'',emailVerified:false,phoneVerified:false,passwordHash:'',companyId:null,requestedCompanyId:null,requestedCompanyName:'',status:'deleted',authVersion:u.authVersion+1,notificationStatus:'pending_login',lastLoginAt:null,deletedAt:this.domain.now()});
      await this.domain.audit(tx,null,'account.deleted','Client account deleted.',null,null,{affectedUserIds:[u.id]});
      return {deleted:true,retained:'Shared company staffing records remain with a non-signing-in account reference. Other participants’ data and independently held business records are not deleted.'};
    });
  }
}
