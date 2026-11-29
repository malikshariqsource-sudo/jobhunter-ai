import html from './index.html';
import privacyHtml from './privacy.html';
import css from './app.css';
import browser from './app.browser';
import manifest from './app.webmanifest';
import heroImage from './career-workspace.jpg';
import icon192 from './icon-192.png';
import icon512 from './icon-512.png';
import { attachmentLimit, cvLimit, cvText, encryptCv, sealAttachment } from './cv.js';
import { jobCatalog, clean } from './jobs.js';
import { reportPdf } from './pdf.js';
import { platformDirectory, platformLinks, hasIndexedSearch, hasJooble, indexSearchSources, searchSources } from './platforms.js';
import { beginGmail, completeGmail, disconnectGmail, gmailConfigured, recruitmentStatuses, revokeGmailToken, upcomingInterviews } from './gmail.js';
import { authorizedBoards } from './submissions.js';
import { emailApplicationRoutes } from './email-application.js';
import { googleFeedUrl, removeGoogleFeed, saveGoogleFeed, syncGoogleFeed } from './google-alert-feed.js';
import { indeedPublisher, indeedPublisherPage } from './indeed.js';
import { authReturnTo } from './web-auth.js';
import { applicationRows, basePreferences, context, day, linkedJobs, mergeJobs, profile, refreshIndexedJobs, reportSummary, reviewRows, runAccount, runDaily, stamp } from './pipeline.js';

const headers = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
  'X-Frame-Options':'DENY','Permissions-Policy':'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':"default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"};
const states=['saved','applied',...recruitmentStatuses,'withdrawn'];
const asJson=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{...headers,'Content-Type':'application/json; charset=utf-8'}});
const asset=(value,type,extra={})=>new Response(value,{headers:{...headers,'Content-Type':type,...extra}});

class FieldError extends Error {constructor(message,status=400){super(message);this.status=status;}}

async function body(request,limit) {
  if(Number(request.headers.get('Content-Length'))>limit) throw new FieldError('This upload is too large.',413);
  const reader=request.body?.getReader();
  if(!reader) throw new FieldError('No data was received.');
  const chunks=[];
  let total=0;
  for (;;) {
    const {value,done}=await reader.read();
    if(done) break;
    total+=value.length;
    if(total>limit){await reader.cancel();throw new FieldError('This upload is too large.',413);}
    chunks.push(value);
  }
  const bytes=new Uint8Array(total);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return bytes.buffer;
}

async function json(request) {
  if(request.headers.get('Content-Type')?.split(';')[0]!=='application/json') throw new FieldError('Expected JSON.',415);
  const bytes=await body(request,8192);
  try{return JSON.parse(new TextDecoder().decode(bytes));}catch{throw new FieldError('Could not read this request.');}
}

function prefs(raw,email,formAvailable,emailAvailable,gmailAvailable) {
  const pieces=value=>[...new Set((Array.isArray(value)?value:String(value??'').split(',')).map(s=>clean(s,70)).filter(Boolean))].slice(0,12);
  return {first:clean(raw?.first,70),last:clean(raw?.last,70),email,phone:clean(raw?.phone,35),roles:pieces(raw?.roles),locations:pieces(raw?.locations),skills:pieces(raw?.skills),
    workplace:['remote','onsite','hybrid'].includes(raw?.workplace)?raw.workplace:'any',
    salary:Math.min(1000000000,Math.max(0,Number(raw?.salary)||0)),currency:/^[A-Z]{3}$/.test(raw?.currency)?raw.currency:'PKR',
    period:['month','hour'].includes(raw?.period)?raw.period:'year',gmailLabel:clean(raw?.gmailLabel,80)||'JobHunter',
    autoApply:formAvailable&&raw?.autoApply===true,autoEmailApply:emailAvailable&&raw?.autoEmailApply===true,emailDigest:gmailAvailable&&raw?.emailDigest===true,
    dailyCap:Math.min(5,Math.max(1,Math.trunc(Number(raw?.dailyCap))||3))};
}

const emailApplicationsAvailable=env=>gmailConfigured(env)&&emailApplicationRoutes(env).size>0;

async function startReadyEmailApplications(env,ctx,owner) {
  if(!ctx||!emailApplicationsAvailable(env))return;
  const ready=await env.DB.prepare(`SELECT 1 AS ready FROM profiles p JOIN gmail_connections g ON g.owner=p.owner
    WHERE p.owner=? AND p.daily=1 AND p.employment_confirmed=0 AND p.cv_attachment IS NOT NULL AND g.can_send=1
    AND json_extract(p.preferences,'$.autoEmailApply')=1`).bind(owner).first();
  if(ready)ctx.waitUntil(jobCatalog(env).then(catalog=>runAccount(env,owner,'email setup',catalog)));
}

const tool={name:'generate_daily_job_reports',description:'Refresh public job feeds and generate today’s private PDF summaries for opted-in workspaces. Returns aggregate status only.',inputSchema:{type:'object',properties:{},additionalProperties:false}};

async function mcp(request,env,owner) {
  const message=await json(request);
  const respond=value=>asJson({jsonrpc:'2.0',id:message.id??null,...value});
  if(message.method==='server/discover')return respond({result:{supportedVersions:['2026-07-28'],capabilities:{tools:{}}}});
  if(message.method==='tools/list')return respond({result:{tools:[tool]}});
  if(message.method==='tools/call'&&message.params?.name===tool.name) {
    if(!owner||!env.JH_OPERATOR_EMAIL||request.headers.get('oai-authenticated-user-email')?.toLowerCase()!==env.JH_OPERATOR_EMAIL.toLowerCase())
      return respond({result:{content:[{type:'text',text:'This job is available to the site publisher.'}],isError:true}});
    return respond({result:{content:[{type:'text',text:JSON.stringify(await runDaily(env))}]}});
  }
  return respond({error:{code:-32601,message:'Method not found.'}});
}

async function cronAuthorized(value,secret) {
  if(!value||value.length>350||!secret||secret.length<32)return false;
  const encode=new TextEncoder();
  const [a,b]=await Promise.all([value,`Bearer ${secret}`].map(x=>crypto.subtle.digest('SHA-256',encode.encode(x))));
  const expected=new Uint8Array(b);
  return new Uint8Array(a).reduce((result,byte,index)=>result|(byte^expected[index]),0)===0;
}

async function dashboard(env,owner) {
  const [p,{results:saved},{results:reports},gmail,{results:inbox},{results:runs},{results:reviews},scheduler,googleFeed]=await Promise.all([profile(env,owner),applicationRows(env,owner),
    env.DB.prepare('SELECT day,email_status FROM daily_reports WHERE owner=? ORDER BY day DESC LIMIT 15').bind(owner).all(),
    env.DB.prepare('SELECT can_send,sender FROM gmail_connections WHERE owner=?').bind(owner).first(),
    env.DB.prepare("SELECT subject,sender,category,received_at,interview_at,job_id,thread_id FROM recruiter_messages WHERE owner=? AND category NOT IN ('alert','review') ORDER BY received_at DESC LIMIT 40").bind(owner).all(),
    env.DB.prepare('SELECT status,trigger,started_at,completed_at,summary FROM automation_runs WHERE owner=? ORDER BY started_at DESC LIMIT 12').bind(owner).all(),reviewRows(env,owner),
    env.DB.prepare('SELECT last_contact FROM automation_health WHERE id=1').first(),
    env.DB.prepare('SELECT last_checked,state FROM google_alert_feeds WHERE owner=?').bind(owner).first()]);
  const candidate=p?.cv?await context(env,owner,await jobCatalog(env),p):null;
  return {profile:{...basePreferences,...JSON.parse(p?.preferences||'{}')},cvUpdated:p?.cv_updated||null,cvRetained:!!p?.cv_attachment,daily:!!p?.daily,
    hired:!!p?.employment_confirmed,searchRoles:candidate?.searchRoles||[],matches:candidate?.matches||[],saved,reports,reviews,day:day(),gmailConnected:!!gmail,
    gmailSender:gmail?.can_send?gmail.sender:null,schedulerLastContact:scheduler?.last_contact||null,googleFeed:googleFeed??null,
    inbox:inbox.map(({thread_id,...message})=>message),upcomingInterviews:upcomingInterviews(inbox),
    runs:runs.map(row=>({...row,summary:JSON.parse(row.summary||'{}')}))};
}

async function deleteWorkspace(env,owner) {
  const id=crypto.randomUUID(),timestamp=stamp();
  const [,lease]=await env.DB.batch([
    env.DB.prepare("UPDATE automation_runs SET status='interrupted',completed_at=? WHERE owner=? AND status='running' AND started_at<?")
      .bind(timestamp,owner,new Date(Date.now()-10*60000).toISOString()),
    env.DB.prepare("INSERT OR IGNORE INTO automation_runs(id,owner,day,trigger,status,started_at) VALUES(?,?,?,'workspace deletion','running',?)")
      .bind(id,owner,day(),timestamp)
  ]);
  if(!lease.meta?.changes)throw new FieldError('Workspace data is in use. Try again after the current run finishes.',409);
  const tables=['oauth_requests','recruiter_messages','google_alert_feeds','private_jobs','discovery_queries','application_reviews',
    'submission_attempts','applications','daily_reports','profiles','automation_runs'];
  let gmail;
  try {
    [gmail]=await env.DB.batch([
      env.DB.prepare('DELETE FROM gmail_connections WHERE owner=? RETURNING refresh_token').bind(owner),
      ...tables.map(table=>env.DB.prepare('DELETE FROM '+table+' WHERE owner=?').bind(owner))
    ]);
  } catch(error) {
    await env.DB.prepare('DELETE FROM automation_runs WHERE owner=? AND id=?').bind(owner,id).run();
    throw error;
  }
  return {ok:true,gmailRevoked:await revokeGmailToken(env,owner,gmail.results?.[0]?.refresh_token)};
}

async function route(request,env,ctx) {
  const url=new URL(request.url), path=url.pathname, method=request.method;
  const indeed=indeedPublisher(env);
  if(indeed&&url.origin===indeed.origin)return indeedPublisherPage(request,url,indeed);
  const indeedOrigin=indeed&&url.origin===indeed.main?indeed.origin:null;
  const email=request.headers.get('oai-authenticated-user-email');
  const owner=email?request.headers.get('oai-authenticated-user-id'):null;
  if(method==='GET'&&path==='/auth/sign-in') {
    const next=authReturnTo(url.searchParams.get('return_to'));
    return new Response(null,{status:303,headers:{...headers,Location:'/signin-with-chatgpt?return_to='+encodeURIComponent(next)}});
  }
  if(method==='POST'&&path==='/auth/sign-out') {
    if(request.headers.get('Origin')!==url.origin)throw new FieldError('Open JobHunter to sign out.',403);
    return new Response(null,{status:303,headers:{...headers,Location:'/signout-with-chatgpt?return_to=%2F'}});
  }
  if(method==='GET'&&path==='/')return asset(html,'text/html; charset=utf-8',indeedOrigin?
    {'Content-Security-Policy':headers['Content-Security-Policy']+'; frame-src '+indeedOrigin}:{});
  if(method==='GET'&&path==='/privacy')return asset(privacyHtml,'text/html; charset=utf-8');
  if(method==='GET'&&path==='/app.css')return asset(css,'text/css; charset=utf-8');
  if(method==='GET'&&path==='/app.js')return asset(browser,'text/javascript; charset=utf-8');
  if(method==='GET'&&path==='/app.webmanifest')return asset(manifest,'application/manifest+json; charset=utf-8');
  if(method==='GET'&&path==='/icon-192.png')return asset(icon192,'image/png',{'Cache-Control':'public, max-age=86400'});
  if(method==='GET'&&path==='/icon-512.png')return asset(icon512,'image/png',{'Cache-Control':'public, max-age=86400'});
  if(method==='GET'&&path==='/career-workspace.jpg')return asset(heroImage,'image/jpeg',{'Cache-Control':'public, max-age=86400'});
  if(method==='GET'&&path==='/api/session')return asJson({signedIn:!!owner,dailyEnabled:!!(env.JH_CRON_TOKEN||env.JH_OPERATOR_EMAIL||env.JH_CLOUDFLARE_CRON==='1'),
    gmailAvailable:gmailConfigured(env),applyAvailable:authorizedBoards(env).size>0,emailApplyAvailable:emailApplicationsAvailable(env),
    joobleAvailable:hasJooble(env),indexedSearch:hasIndexedSearch(env),indeedOrigin});
  if(method==='GET'&&path==='/api/sources')return asJson({platforms:platformDirectory(url.searchParams.get('q'),url.searchParams.get('place'),{
    indexed:hasIndexedSearch(env),indeed:!!indeedOrigin,authorizedForms:authorizedBoards(env).size>0})});
  if(method==='POST'&&path==='/mcp')return mcp(request,env,owner);
  if(method==='POST'&&path==='/api/internal/automation') {
    if(!await cronAuthorized(request.headers.get('Authorization'),env.JH_CRON_TOKEN))throw new FieldError('Scheduler authorization required.',401);
    return asJson(await runDaily(env));
  }
  if(method==='GET'&&path==='/oauth/gmail') {
    if(!owner)throw new FieldError('Sign in before connecting Gmail.',401);
    try{await completeGmail(env,owner,url);}
    catch{return asJson({error:'Gmail authorization was not completed. Return to My profile and connect again.'},400);}
    await startReadyEmailApplications(env,ctx,owner);
    return new Response(null,{status:303,headers:{...headers,Location:'/#profile'}});
  }
  if(method==='GET'&&path==='/api/jobs') {
    const current=await jobCatalog(env,{preferFresh:!!owner&&url.searchParams.get('refresh')==='1'});
    const listings=mergeJobs([...current.jobs,...(owner?await linkedJobs(env,owner):[])]);
    const query=clean(url.searchParams.get('q'),80).toLowerCase().split(/\s+/).filter(Boolean);
    const place=clean(url.searchParams.get('place'),65).toLowerCase();
    const remote=url.searchParams.get('remote')==='1';
    const offset=Math.min(5000,Math.max(0,Math.trunc(Number(url.searchParams.get('offset')))||0));
    const pageSize=30;
    const source=url.searchParams.get('source')||'all';
    const selected=listings.filter(job=>(source==='all'||job.sources.includes(source))&&
      query.every(word=>(job.title+' '+job.company+' '+job.description).toLowerCase().includes(word))&&
      (!place||(job.location||'').toLowerCase().includes(place)||(!job.location&&job.searchLocation?.toLowerCase()===place))&&(!remote||job.workplace==='remote'));
    return asJson({...current,count:listings.length,liveCount:current.jobs.filter(job=>job.verified&&!job.stale).length,total:selected.length,
      jobs:selected.slice(offset,offset+pageSize),nextOffset:offset+pageSize<selected.length?offset+pageSize:null,
      sources:searchSources,platformLinks:platformLinks(url.searchParams.get('q'),url.searchParams.get('place'))});
  }
  if(!path.startsWith('/api/'))return asJson({error:'Page not found.'},404);
  if(!owner)return asJson({error:'Sign in to open your private workspace.'},401);
  if(method!=='GET'&&request.headers.get('Origin')!==url.origin)throw new FieldError('Open JobHunter to make this change.',403);
  if(method==='POST'&&path==='/api/jobs/refresh-sources') {
    if(!hasIndexedSearch(env))throw new FieldError('The publisher has not enabled licensed search.',503);
    const value=await json(request), role=clean(value?.q,80), location=clean(value?.place,70), source=value?.source||'all';
    if(!/\p{L}/u.test(role)||!indexSearchSources.has(source))throw new FieldError('Enter a role and choose an available search source.');
    return asJson(await refreshIndexedJobs(env,owner,{roles:[role],locations:[location]},source,true));
  }
  if(method==='GET'&&path==='/api/workspace')return asJson(await dashboard(env,owner));
  if(method==='POST'&&path==='/api/google-alert-feed') {
    if(!env.JH_CV_KEY)throw new FieldError('Google Alerts storage has not been configured.',503);
    const feed=googleFeedUrl((await json(request))?.url);
    if(!feed)throw new FieldError('Paste the RSS feed address from Google Alerts.');
    await saveGoogleFeed(env,owner,feed);
    return asJson({connected:true,...await syncGoogleFeed(env,owner)});
  }
  if(method==='POST'&&path==='/api/google-alert-feed/refresh')return asJson(await syncGoogleFeed(env,owner));
  if(method==='DELETE'&&path==='/api/google-alert-feed') {
    await removeGoogleFeed(env,owner);
    return asJson({ok:true});
  }
  if(method==='DELETE'&&path==='/api/workspace') {
    if((await json(request))?.confirmation!=='DELETE')throw new FieldError('Type DELETE to confirm workspace deletion.');
    return asJson(await deleteWorkspace(env,owner));
  }
  if(method==='POST'&&path==='/api/automation/run') {
    const result=await runAccount(env,owner,'manual',await jobCatalog(env,{preferFresh:true}));
    return asJson(result,result.status==='failed'?502:200);
  }
  if(method==='POST'&&path==='/api/automation/control') {
    const value=await json(request);
    if(value?.hired===true) {
      await env.DB.prepare('INSERT INTO profiles(owner,daily,employment_confirmed) VALUES(?,0,1) ON CONFLICT(owner) DO UPDATE SET daily=0,employment_confirmed=1')
        .bind(owner).run();
      return asJson({ok:true});
    }
    if(typeof value?.enabled!=='boolean')throw new FieldError('Choose whether daily automation is enabled.');
    await env.DB.prepare(`INSERT INTO profiles(owner,daily) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET daily=excluded.daily,
      employment_confirmed=CASE WHEN excluded.daily=1 THEN 0 ELSE profiles.employment_confirmed END`).bind(owner,Number(value.enabled)).run();
    return asJson({ok:true});
  }
  if(method==='POST'&&path==='/api/gmail/connect') {
    const send=request.body&&(await json(request))?.send===true;
    const authorizationUrl=await beginGmail(env,owner,send);
    if(!authorizationUrl)throw new FieldError('The publisher has not configured Gmail for this deployment.',503);
    return asJson({authorizationUrl});
  }
  if(method==='POST'&&path==='/api/gmail/disconnect')return asJson({revoked:await disconnectGmail(env,owner)});
  if(method==='POST'&&path==='/api/profile') {
    const value=await json(request);
    const updated=prefs(value,email,authorizedBoards(env).size>0,emailApplicationsAvailable(env),gmailConfigured(env));
    const previouslyEnabled=updated.autoEmailApply&&ctx?(await env.DB.prepare("SELECT json_extract(preferences,'$.autoEmailApply') AS enabled FROM profiles WHERE owner=?").bind(owner).first())?.enabled:false;
    await env.DB.prepare(`INSERT INTO profiles(owner,preferences,daily) VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET preferences=excluded.preferences,
      daily=CASE WHEN ? AND profiles.employment_confirmed=0 THEN excluded.daily ELSE profiles.daily END`)
      .bind(owner,JSON.stringify(updated),Number(value?.daily===true),Number(typeof value?.daily==='boolean')).run();
    if(updated.autoEmailApply&&!previouslyEnabled)await startReadyEmailApplications(env,ctx,owner);
    return asJson({ok:true});
  }
  if(method==='POST'&&path==='/api/cv') {
    const data=await body(request,cvLimit);
    const retain=request.headers.get('X-Keep-CV-Attachment')==='yes';
    if(retain&&data.byteLength>attachmentLimit)throw new FieldError('Choose a CV under 650 KB for automatic attachments, or upload it for matching only.',413);
    let extracted,filename;
    try{filename=decodeURIComponent(request.headers.get('X-Filename')||'');extracted=await cvText(data,filename);}
    catch(error){throw new FieldError(/^Choose|^Use a|^The DOCX/.test(error.message)?error.message:'This document could not be read. Try a text-readable CV.');}
    const encrypted=await encryptCv(extracted,owner,env.JH_CV_KEY);
    const attached=retain?await sealAttachment(data,filename,owner,env.JH_CV_KEY):null;
    const start=request.headers.get('X-Start-Daily')==='yes';
    await env.DB.prepare(`INSERT INTO profiles(owner,cv,cv_updated,cv_attachment,daily) VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE
      SET cv=excluded.cv,cv_updated=excluded.cv_updated,cv_attachment=excluded.cv_attachment,
      daily=CASE WHEN excluded.daily=1 AND profiles.employment_confirmed=0 THEN 1 ELSE profiles.daily END`)
      .bind(owner,encrypted,stamp(),attached,Number(start)).run();
    const running=!!ctx&&(await profile(env,owner))?.daily===1;
    if(running)ctx.waitUntil(jobCatalog(env).then(catalog=>runAccount(env,owner,'upload',catalog)));
    return asJson({ok:true,running});
  }
  if(method==='DELETE'&&path==='/api/cv') {
    await env.DB.prepare('UPDATE profiles SET cv=NULL,cv_updated=NULL,cv_attachment=NULL,daily=0 WHERE owner=?').bind(owner).run();
    return asJson({ok:true});
  }
  if(method==='POST'&&path==='/api/applications') {
    const {id,status}=await json(request)??{};
    if(typeof id!=='string'||id.length>280||!states.includes(status))throw new FieldError('Choose a job and a valid status.');
    const current=await env.DB.prepare('SELECT job_id,status FROM applications WHERE owner=? AND job_id=?').bind(owner,id).first();
    if(current&&status==='saved')return asJson({ok:true});
    if(!current) {
      const job=(await linkedJobs(env,owner)).find(item=>item.id===id)||(await jobCatalog(env)).jobs.find(item=>item.id===id);
      if(!job)throw new FieldError('This vacancy is no longer available in your feeds.',404);
      const count=await env.DB.prepare('SELECT count(*) AS total FROM applications WHERE owner=?').bind(owner).first();
      if(Number(count.total)>=150)throw new FieldError('This workspace has reached its 150-job limit.',409);
      await env.DB.prepare('INSERT INTO applications(owner,job_id,company,title,url,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(owner,job_id) DO NOTHING')
        .bind(owner,id,job.company,job.title,job.url,stamp()).run();
    }
    await env.DB.prepare(`UPDATE applications SET status=?,updated_at=?,
      applied_at=CASE WHEN ?='applied' THEN coalesce(applied_at,?) ELSE applied_at END,
      reply_at=CASE WHEN status<>? AND ? THEN ? ELSE reply_at END
      WHERE owner=? AND job_id=?`).bind(status,stamp(),status,stamp(),status,Number(recruitmentStatuses.includes(status)),stamp(),owner,id).run();
    return asJson({ok:true});
  }
  if(method==='GET'&&path==='/api/report.pdf') {
    const date=url.searchParams.get('day')||day();
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date>day()||!Number.isFinite(Date.parse(date)))throw new FieldError('Choose a valid date.');
    const cached=await env.DB.prepare('SELECT payload FROM daily_reports WHERE owner=? AND day=?').bind(owner,date).first();
    let report;
    if(cached&&date!==day())report=JSON.parse(cached.payload);
    else {
      const matches=await context(env,owner,await jobCatalog(env),await profile(env,owner));
      report=await reportSummary(env,owner,date,matches);
    }
    return new Response(reportPdf(report),{headers:{...headers,'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="Crownix-JobHunter-${date}.pdf"`}});
  }
  return asJson({error:'Page not found.'},404);
}

export default {
  async fetch(request,env,ctx) {
    try{return await route(request,env,ctx);}
    catch(error){return asJson({error:error instanceof FieldError?error.message:'JobHunter could not complete this request. Try again shortly.'},error.status||500);}
  },
  scheduled(event,env,ctx){ctx.waitUntil(runDaily(env));}
};
