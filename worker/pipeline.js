import { match, coverLetter, inferSearchRoles, prepareCandidate } from './match.js';
import { decryptCv } from './cv.js';
import { jobCatalog } from './jobs.js';
import { hasIndexedSearch, indexedJobs, jobSources, syndicatedJobs } from './platforms.js';
import { gmailApplicationAccess, importantReplies, scanGmail, sendGmailMessage } from './gmail.js';
import { submitApplications } from './submissions.js';
import { reportMessage } from './email-application.js';
import { reportPdf } from './pdf.js';
import { syncGoogleFeed } from './google-alert-feed.js';

export const basePreferences={first:'',last:'',email:'',phone:'',roles:[],locations:[],skills:[],workplace:'any',salary:0,currency:'PKR',period:'year',gmailLabel:'JobHunter',autoApply:false,autoEmailApply:false,emailDigest:false,dailyCap:3};
export const stamp=()=>new Date().toISOString();
export const day=(date=new Date())=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Karachi',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
export const profile=(env,owner)=>env.DB.prepare('SELECT preferences,cv,cv_updated,cv_attachment,daily,employment_confirmed FROM profiles WHERE owner=?').bind(owner).first();
export const applicationRows=(env,owner)=>env.DB.prepare(`SELECT a.job_id,a.company,a.title,a.url,a.status,a.applied_at,a.reply_at,a.updated_at,s.receipt,s.channel,s.recipient
  FROM applications a LEFT JOIN submission_attempts s ON s.owner=a.owner AND s.job_id=a.job_id WHERE a.owner=? ORDER BY a.updated_at DESC LIMIT 150`).bind(owner).all();
const replyRows=(env,owner)=>env.DB.prepare("SELECT sender,subject,category,received_at,interview_at,job_id FROM recruiter_messages WHERE owner=? AND category NOT IN ('alert','review') ORDER BY received_at DESC LIMIT 125").bind(owner).all();
export const reviewRows=(env,owner)=>env.DB.prepare(`SELECT r.*,s.status AS delivery FROM application_reviews r
  LEFT JOIN submission_attempts s ON s.owner=r.owner AND s.job_id=r.job_id
  WHERE r.owner=? AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.owner=r.owner AND a.job_id=r.job_id AND (a.applied_at IS NOT NULL OR a.status='withdrawn'))
  AND r.updated_at>? ORDER BY r.updated_at DESC LIMIT 30`).bind(owner,new Date(Date.now()-14*86400000).toISOString()).all();

export async function linkedJobs(env,owner) {
  const {results}=await env.DB.prepare('SELECT payload FROM private_jobs WHERE owner=? AND expires_at>? ORDER BY expires_at DESC LIMIT 140').bind(owner,Date.now()).all();
  return results.map(row=>JSON.parse(row.payload));
}

async function storeLinked(env,owner,jobs) {
  if(!jobs.length)return;
  const validUntil=Date.now()+2*86400000;
  await env.DB.batch(jobs.map(job=>env.DB.prepare('INSERT INTO private_jobs(owner,job_id,payload,expires_at) VALUES(?,?,?,?) ON CONFLICT(owner,job_id) DO UPDATE SET payload=excluded.payload,expires_at=excluded.expires_at')
    .bind(owner,job.id,JSON.stringify(job),validUntil)));
}

export function mergeJobs(jobs) {
  const urls=new Map(), employerRoles=new Set();
  for(const job of jobs) {
    const previous=urls.get(job.url);
    if(previous) {
      previous.sources=[...new Set([...previous.sources,...jobSources(job)])];
      previous.viaGoogleAlert=!!(previous.viaGoogleAlert||job.viaGoogleAlert);
      continue;
    }
    const key=job.verified?[job.company,job.title,job.location].join('|').toLowerCase():'';
    if(key&&employerRoles.has(key))continue;
    if(key)employerRoles.add(key);
    urls.set(job.url,{...job,sources:jobSources(job)});
  }
  return [...urls.values()];
}

export async function refreshIndexedJobs(env,owner,preference,source='all',onDemand=false) {
  if(!hasIndexedSearch(env)||!preference.roles.length)return {count:0,unavailable:[],limited:false};
  const date=day(), key=onDemand?'web-index-on-demand':'web-index';
  await env.DB.prepare('DELETE FROM discovery_queries WHERE owner=? AND day<?').bind(owner,day(new Date(Date.now()-7*86400000))).run();
  const claim=await env.DB.prepare('INSERT OR IGNORE INTO discovery_queries(owner,provider,day) VALUES(?,?,?)').bind(owner,key,date).run();
  if(!claim.meta?.changes)return {count:0,unavailable:[],limited:true};
  const indexed=await indexedJobs(env,preference,source);
  await storeLinked(env,owner,indexed.jobs);
  return {count:indexed.jobs.length,unavailable:indexed.unavailable,limited:false};
}

export async function context(env,owner,catalog,p) {
  const preference={...basePreferences,...JSON.parse(p?.preferences||'{}')};
  const cv=await decryptCv(p?.cv,owner,env.JH_CV_KEY);
  const jobs=mergeJobs([...catalog.jobs,...await linkedJobs(env,owner)]);
  if(!cv)return {jobs,matches:[],preference,searchRoles:[],cv:''};
  const candidate=prepareCandidate(cv,preference);
  const matches=jobs.map(job=>({job,evidence:match(job,cv,preference,candidate)})).filter(({evidence})=>evidence.score>=45)
    .sort((a,b)=>b.evidence.score-a.evidence.score).slice(0,60)
    .map(({job,evidence})=>({...job,...evidence,letter:job.verified?coverLetter(job,cv,preference,evidence):null}));
  const inferred=inferSearchRoles(cv);
  const searchRoles=preference.roles.length?preference.roles:inferred.length?inferred:matches.filter(job=>job.verified&&job.score>=70).slice(0,1).map(job=>job.title);
  return {jobs,matches,preference,searchRoles,cv};
}

export async function reportSummary(env,owner,date,discovery) {
  const [{results:tracked},{results:mail},{results:reviews},{results:attempts}]=await Promise.all([applicationRows(env,owner),replyRows(env,owner),reviewRows(env,owner),env.DB.prepare(
    "SELECT job_id,company,title,status,channel,recipient,updated_at FROM submission_attempts WHERE owner=? AND status IN ('sending','verify','review') ORDER BY updated_at DESC LIMIT 40").bind(owner).all()]);
  const onDay=value=>value&&day(new Date(value))===date;
  const received=mail.filter(item=>onDay(item.received_at)).map(item=>({company:item.sender,title:item.subject,status:item.category,interview_at:item.interview_at,job_id:item.job_id}));
  const manual=tracked.filter(item=>onDay(item.reply_at)&&!received.some(row=>row.job_id===item.job_id));
  const ranked=new Set(discovery.matches.map(item=>item.id));
  const vacancies=[...discovery.matches,...discovery.jobs.filter(item=>!ranked.has(item.id)&&item.verified)]
    .slice(0,15).map(({company,title,source,score,location,viaGoogleAlert})=>({
      company,title,source:viaGoogleAlert?'Google alert / '+source:source,score,location
    }));
  return {day:date,matches:discovery.matches.length,discovered:discovery.jobs.length,vacancies,applied:tracked.filter(item=>onDay(item.applied_at)),
    replies:[...received,...manual],pending:[...attempts.map(item=>({...item,status:item.status==='review'?'Review application delivery':'Verify delivery before applying again'})),
      ...reviews.filter(item=>!attempts.some(attempt=>attempt.job_id===item.job_id)).map(item=>({...item,status:item.reason})),
      ...tracked.filter(item=>item.status==='saved'||item.status==='applied')].slice(0,35)};
}

async function deliverDailyReport(env,owner,report) {
  const date=report.day;
  const grant=await gmailApplicationAccess(env,owner).catch(()=>null);
  if(!grant) {
    await env.DB.prepare("UPDATE daily_reports SET email_status='needs_connection' WHERE owner=? AND day=? AND email_status IS NULL").bind(owner,date).run();
    return 'needs_connection';
  }
  const important=report.replies.filter(reply=>importantReplies.has(reply.status));
  const message=[`Your JobHunter AI report for ${date} is attached.`,
    `${report.matches} matches, ${report.applied.length} recorded applications and ${report.replies.length} recruiter updates.`,
    ...(important.length?['Updates to review:',...important.slice(0,8).map(reply=>`- ${reply.title}`)]:[]),
    'Crownix Technologies'].join('\n\n');
  const raw=await reportMessage(grant.sender,date,message,reportPdf(report));
  if(!raw)return 'needs_connection';
  const claim=await env.DB.prepare(`UPDATE daily_reports SET email_status='sending' WHERE owner=? AND day=? AND email_status IS NULL
    AND EXISTS (SELECT 1 FROM profiles p WHERE p.owner=? AND p.daily=1 AND p.employment_confirmed=0 AND json_extract(p.preferences,'$.emailDigest')=1)
    AND EXISTS (SELECT 1 FROM gmail_connections g WHERE g.owner=? AND g.can_send=1 AND g.sender=? AND g.connected_at=?)`)
    .bind(owner,date,owner,owner,grant.sender,grant.connectedAt).run();
  if(claim.meta?.changes!==1)return (await env.DB.prepare('SELECT email_status FROM daily_reports WHERE owner=? AND day=?').bind(owner,date).first())?.email_status||null;
  const delivery=await sendGmailMessage(grant.accessToken,raw).catch(()=>({status:'verify',receipt:null}));
  const status=delivery.status==='accepted'?'sent':delivery.status;
  await env.DB.prepare("UPDATE daily_reports SET email_status=?,email_receipt=? WHERE owner=? AND day=? AND email_status='sending'")
    .bind(status,delivery.receipt,owner,date).run();
  return status;
}

export async function runAccount(env,owner,trigger,catalog) {
  const p=await profile(env,owner);
  if(!p||p.employment_confirmed||(trigger==='scheduled'&&!p.daily))return {status:'paused'};
  const started=stamp(),date=day(),run=crypto.randomUUID();
  await env.DB.prepare("UPDATE automation_runs SET status='interrupted',completed_at=? WHERE owner=? AND status='running' AND started_at<?")
    .bind(started,owner,new Date(Date.now()-10*60000).toISOString()).run();
  const lease=await env.DB.prepare(`INSERT OR IGNORE INTO automation_runs(id,owner,day,trigger,status,started_at)
    SELECT ?,?,?,?,'running',? WHERE EXISTS(SELECT 1 FROM profiles p WHERE p.owner=? AND p.employment_confirmed=0 AND (?<>'scheduled' OR p.daily=1))
    AND (?<>'scheduled' OR NOT EXISTS (SELECT 1 FROM automation_runs WHERE owner=? AND day=? AND trigger='scheduled' AND status='complete'))`)
    .bind(run,owner,date,trigger,started,owner,trigger,trigger,owner,date).run();
  if(lease.meta?.changes!==1)return {status:'skipped'};
  let stage='search';
  const advance=()=>env.DB.prepare("UPDATE automation_runs SET summary=? WHERE id=? AND status='running'").bind(JSON.stringify({stage}),run).run();
  try {
    const notes=[];
    await advance();
    await env.DB.prepare('DELETE FROM private_jobs WHERE owner=? AND expires_at<=?').bind(owner,Date.now()).run();
    const initial=await context(env,owner,catalog,p);
    const preference={...initial.preference,roles:initial.searchRoles};
    let mailbox={newReplies:0,alerts:[],connected:false};
    stage='inbox';
    await advance();
    try{mailbox=await scanGmail(env,owner,preference);}catch(error){notes.push(error.message);}
    stage='search';
    await advance();
    const google=await syncGoogleFeed(env,owner);
    if(google.unavailable)notes.push('The connected Google Alerts feed was unavailable.');
    try{await storeLinked(env,owner,await syndicatedJobs(env,preference));}catch(error){notes.push(error.message);}
    const indexed=await refreshIndexedJobs(env,owner,preference);
    if(indexed.unavailable.length)notes.push('Indexed listings temporarily unavailable from '+indexed.unavailable.join(', ')+'.');
    const fresh=await context(env,owner,catalog,p);
    stage='applications';
    await advance();
    const delivery=await submitApplications(env,owner,p||{},run,date,fresh.matches,fresh.cv,fresh.preference);
    stage='report';
    await advance();
    const report=await reportSummary(env,owner,date,fresh);
    if(mailbox.limited)notes.push('The Gmail scan reached its limit. Older labeled mail may still need review.');
    if(mailbox.labelMissing)notes.push('Add the selected Gmail label to job alerts and other recruiter mail.');
    if(mailbox.threadUnavailable)notes.push('Some tracked Gmail conversations could not be checked.');
    await env.DB.prepare('INSERT INTO daily_reports(owner,day,payload,created_at) VALUES(?,?,?,?) ON CONFLICT(owner,day) DO UPDATE SET payload=excluded.payload,created_at=excluded.created_at')
      .bind(owner,date,JSON.stringify(report),stamp()).run();
    let digest=null;
    if(trigger==='scheduled'&&fresh.preference.emailDigest) {
      stage='delivery';
      await advance();
      try {digest=await deliverDailyReport(env,owner,report);}
      catch {notes.push('The PDF was saved. Check the tracker for email delivery status.');}
    }
    const result={status:'complete',discovered:fresh.jobs.length,matches:fresh.matches.length,sent:delivery.sent,emailed:delivery.emailed,needsReview:delivery.verify+delivery.review,
      newReplies:mailbox.newReplies,alerts:mailbox.alerts.length+google.count,digest,notes};
    await env.DB.prepare("UPDATE automation_runs SET status='complete',completed_at=?,summary=? WHERE id=? AND status='running'").bind(stamp(),JSON.stringify(result),run).run();
    return result;
  } catch {
    await env.DB.prepare("UPDATE automation_runs SET status='failed',completed_at=?,summary=? WHERE id=? AND status='running'").bind(stamp(),JSON.stringify({stage,error:'A workflow stage failed. Review connector setup and run again.'}),run).run();
    return {status:'failed'};
  }
}

export async function runDaily(env) {
  const date=day();
  await env.DB.prepare('INSERT INTO automation_health(id,last_contact) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last_contact=excluded.last_contact').bind(stamp()).run();
  const rows=(await env.DB.prepare(`SELECT owner FROM profiles p WHERE daily=1 AND employment_confirmed=0 AND NOT EXISTS (SELECT 1 FROM automation_runs r WHERE r.owner=p.owner AND r.day=? AND r.trigger='scheduled' AND r.status='complete')
    AND NOT EXISTS(SELECT 1 FROM automation_runs r WHERE r.owner=p.owner AND r.status='running' AND started_at>?)
    AND (SELECT count(*) FROM automation_runs r WHERE r.owner=p.owner AND r.day=? AND r.trigger='scheduled' AND r.status='failed') < 2
    ORDER BY coalesce((SELECT max(r.started_at) FROM automation_runs r WHERE r.owner=p.owner AND r.day=? AND r.trigger='scheduled'),''),p.owner LIMIT 2`)
    .bind(date,new Date(Date.now()-10*60000).toISOString(),date,date).all()).results;
  if(!rows.length)return {day:date,processed:0,remaining:false,failed:0};
  const catalog=await jobCatalog(env);
  const summary={day:date,processed:0,remaining:rows.length>1,failed:0};
  const result=await runAccount(env,rows[0].owner,'scheduled',catalog);
  if(result.status==='failed'){summary.failed++;summary.remaining=true;}
  if(result.status==='complete')summary.processed++;
  return summary;
}
