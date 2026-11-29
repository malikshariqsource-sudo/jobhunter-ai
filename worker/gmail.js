import { decryptCv, encryptCv } from './cv.js';
import { alertJobs } from './platforms.js';
import { clean } from './jobs.js';
import { has, suspicious } from './match.js';
import { validMailbox } from './email-application.js';

const exchangeUrl='https://oauth2.googleapis.com/token';
const revokeUrl='https://oauth2.googleapis.com/revoke';
const mailbox='https://gmail.googleapis.com/gmail/v1/users/me/';
const scope='https://www.googleapis.com/auth/gmail.readonly';
const sendScope='https://www.googleapis.com/auth/gmail.send';
const encodeUrl=bytes=>btoa(String.fromCharCode(...bytes)).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
const random=()=>encodeUrl(crypto.getRandomValues(new Uint8Array(32)));
const secretOwner=owner=>'gmail:'+owner;
export const gmailConfigured=env=>!!(env.JH_GMAIL_CLIENT_ID&&env.JH_GMAIL_CLIENT_SECRET&&env.JH_CV_KEY&&/^https:\/\/[a-z0-9.-]+$/i.test(env.JH_PUBLIC_ORIGIN||''));

async function token(env,fields) {
  const response=await fetch(exchangeUrl,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(7000),
    body:new URLSearchParams({client_id:env.JH_GMAIL_CLIENT_ID,client_secret:env.JH_GMAIL_CLIENT_SECRET,...fields})});
  if(!response.ok)throw new Error('Gmail authorization could not be completed. Reconnect the account.');
  return response.json();
}

export async function beginGmail(env,owner,send=false) {
  if(!gmailConfigured(env))return null;
  const state=random(), verifier=random();
  const challenge=encodeUrl(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  await env.DB.prepare('DELETE FROM oauth_requests WHERE owner=? OR expires_at<?').bind(owner,Date.now()).run();
  await env.DB.prepare('INSERT INTO oauth_requests(state,owner,verifier,expires_at,wants_send) VALUES(?,?,?,?,?)').bind(state,owner,verifier,Date.now()+10*60000,Number(send)).run();
  return 'https://accounts.google.com/o/oauth2/v2/auth?'+new URLSearchParams({client_id:env.JH_GMAIL_CLIENT_ID,
    redirect_uri:env.JH_PUBLIC_ORIGIN+'/oauth/gmail',response_type:'code',scope:send?scope+' '+sendScope:scope,access_type:'offline',prompt:'consent',
    state,code_challenge:challenge,code_challenge_method:'S256'});
}

export async function completeGmail(env,owner,url) {
  if(!gmailConfigured(env))throw new Error('Gmail is unavailable.');
  const state=url.searchParams.get('state'),code=url.searchParams.get('code');
  if(!state||!code||!/^[a-zA-Z0-9_-]{43}$/.test(state)||code.length>2048)throw new Error('Invalid authorization response.');
  const request=await env.DB.prepare('UPDATE oauth_requests SET expires_at=0 WHERE state=? AND owner=? AND expires_at>? RETURNING verifier,wants_send').bind(state,owner,Date.now()).first();
  if(!request)throw new Error('The Gmail authorization expired.');
  try {
    const result=await token(env,{grant_type:'authorization_code',code,code_verifier:request.verifier,redirect_uri:env.JH_PUBLIC_ORIGIN+'/oauth/gmail'});
    const granted=String(result.scope||'').split(/\s+/);
    if(!result.refresh_token||!granted.includes(scope)||(request.wants_send&&!granted.includes(sendScope)))throw new Error('Gmail access was not granted.');
    let sender=null;
    if(request.wants_send) {
      if(typeof result.access_token!=='string'||!result.access_token)throw new Error('Gmail sender could not be verified.');
      const response=await fetch(mailbox+'profile',{headers:{Authorization:'Bearer '+result.access_token},redirect:'manual',signal:AbortSignal.timeout(6500)});
      if(!response.ok)throw new Error('Gmail sender could not be verified.');
      sender=(await response.json()).emailAddress;
      if(!validMailbox(sender))throw new Error('Gmail sender could not be verified.');
    }
    const sealed=await encryptCv(result.refresh_token,secretOwner(owner),env.JH_CV_KEY);
    const inserted=await env.DB.prepare(`INSERT INTO gmail_connections(owner,refresh_token,connected_at,can_send,sender)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM oauth_requests WHERE state=? AND owner=? AND expires_at=0)
      ON CONFLICT(owner) DO UPDATE SET refresh_token=excluded.refresh_token,connected_at=excluded.connected_at,can_send=excluded.can_send,sender=excluded.sender`)
      .bind(owner,sealed,new Date().toISOString(),Number(!!sender),sender,state,owner).run();
    if(!inserted.meta?.changes) {
      const current=await env.DB.prepare('SELECT 1 AS connected FROM gmail_connections WHERE owner=?').bind(owner).first();
      if(!current)await revokeGmailToken(env,owner,sealed);
      throw new Error('Gmail authorization was canceled.');
    }
  } finally {
    await env.DB.prepare('DELETE FROM oauth_requests WHERE state=? AND owner=?').bind(state,owner).run();
  }
}

export async function gmailApplicationAccess(env,owner) {
  if(!gmailConfigured(env))return null;
  const grant=await env.DB.prepare('SELECT refresh_token,connected_at,sender FROM gmail_connections WHERE owner=? AND can_send=1').bind(owner).first();
  if(!grant||!validMailbox(grant.sender))return null;
  const refresh_token=await decryptCv(grant.refresh_token,secretOwner(owner),env.JH_CV_KEY);
  const issued=await token(env,{grant_type:'refresh_token',refresh_token});
  if(!issued.access_token||(issued.scope&&!String(issued.scope).split(/\s+/).includes(sendScope)))return null;
  return {accessToken:issued.access_token,sender:grant.sender,connectedAt:grant.connected_at};
}

export async function sendGmailMessage(accessToken,raw) {
  const response=await fetch(mailbox+'messages/send',{method:'POST',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json'},
    body:JSON.stringify({raw}),redirect:'manual',signal:AbortSignal.timeout(11000)});
  const result=await response.json().catch(()=>null);
  const validId=value=>typeof value==='string'&&/^[a-z0-9_-]{1,125}$/i.test(value);
  if(response.ok&&validId(result?.id))return {status:'accepted',receipt:result.id,threadId:validId(result.threadId)?result.threadId:null};
  return {status:[400,401,403,404,422,429].includes(response.status)?'review':'verify',receipt:null,threadId:null};
}

export async function disconnectGmail(env,owner) {
  const [removed]=await env.DB.batch([
    env.DB.prepare('DELETE FROM gmail_connections WHERE owner=? RETURNING refresh_token').bind(owner),
    env.DB.prepare('DELETE FROM oauth_requests WHERE owner=?').bind(owner)
  ]);
  return revokeGmailToken(env,owner,removed.results?.[0]?.refresh_token);
}

export async function revokeGmailToken(env,owner,sealed) {
  if(!sealed)return true;
  try {
    const refresh=await decryptCv(sealed,secretOwner(owner),env.JH_CV_KEY);
    return (await fetch(revokeUrl,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(5000),body:new URLSearchParams({token:refresh})})).ok;
  }catch{return false;}
}

const topics=[
  ['delivery',/\b(?:delivery status notification|mail delivery failed|undeliverable|address not found|message not delivered)\b/i],
  ['rejection',/\b(?:regret to inform|not (?:moving|proceeding|(?:been )?selected)|(?:will not|won't) (?:be moving|move forward|proceed)|(?:selected|chosen|proceeding with|moving forward with) other candidates|unsuccessful)\b/i],
  ['offer',/\b(?:offer letter|job offer|pleased to offer|offer of employment|formal offer)\b/i],
  ['interview_cancelled',/\b(?:(?:interview|phone screen|screening call) (?:cancellation|(?:has been |is |was )?cancell?ed)|(?:cancell?ed|cancellation)[: ]+.{0,80}\b(?:interview|phone screen|screening call)|cancel (?:the|our|your) (?:interview|phone screen|screening call))\b/i],
  ['phone_screen',/\b(?:phone screen(?:ing)?|telephone (?:screening|interview)|phone interview|recruiter call|screening call|interview call|introductory call|schedule (?:a|your) call)\b/i],
  ['assessment',/\b(?:assessment|coding (?:challenge|test)|take.home exercise|technical test)\b/i],
  ['interview',/\b(?:interview invitation|interview schedule|(?:schedule|reschedule) (?:an|the|our|your) interview|(?:selected|shortlisted|invite you) (?:to|for) (?:an?|the|your) interview|interview with|(?:technical|video|zoom|teams|rescheduled) interview|interview (?:confirmation|rescheduled|details))\b/i],
  ['selection',/\b(?:you(?:'ve| have) been (?:shortlisted|selected)|you (?:are|were) (?:shortlisted|selected)|we (?:have )?(?:shortlisted|selected) you|application shortlisted|shortlist confirmation|selection (?:notice|notification|confirmation)|advance(?:d)? to the next (?:round|stage))\b/i],
  ['received',/\b(?:application received|received your application|thank you for applying|thanks for applying)\b/i]
];
export function categorize(subject,snippet) {
  if(suspicious(subject+' '+snippet))return 'review';
  const header=topics.find(([,re])=>re.test(subject))?.[0];
  const preview=topics.find(([,re])=>re.test(snippet))?.[0];
  if(/^(?:re|fw|fwd):/i.test(subject)&&preview&&preview!=='received')return preview;
  return header||preview||'review';
}

function mimeText(part,type) {
  let result='';
  if(part?.mimeType===type&&typeof part.body?.data==='string'&&part.body.data.length<400000) {
    try{result=new TextDecoder().decode(Uint8Array.from(atob(part.body.data.replace(/-/g,'+').replace(/_/g,'/')),ch=>ch.charCodeAt(0)));}catch{}
  }
  for(const child of (part?.parts||[]).slice(0,20))result=(result+'\n'+mimeText(child,type)).slice(0,250000);
  return result;
}

const appointments=new Set(['interview','phone_screen']);
export const recruitmentStatuses=['phone_screen','interview','interview_cancelled','assessment','selection','offer','rejection'];
export const importantReplies=new Set([...recruitmentStatuses,'delivery']);

function appointmentFrom(detail,text) {
  const invitation=mimeText(detail.payload,'text/calendar').replace(/\r?\n[ \t]/g,'');
  if(/^(?:METHOD:CANCEL|STATUS:CANCELLED)\r?$/im.test(invitation))return {cancelled:true,startsAt:null};
  const calendarMatches=[...invitation.matchAll(/^DTSTART:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\r?$/gim)];
  const calendarDate=calendarMatches.length===1?calendarMatches[0].slice(1):null;
  const dates=new Set(text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})/g)||[]);
  const date=calendarDate?calendarDate.slice(0,3).join('-')+'T'+calendarDate.slice(3).join(':')+'Z':dates.size===1?[...dates][0]:null;
  return {cancelled:false,startsAt:date&&Number.isFinite(Date.parse(date))?new Date(date).toISOString():null};
}

export function upcomingInterviews(inbox,now=Date.now()) {
  const seen=new Set(), upcoming=[];
  for(const {thread_id,...message} of inbox) {
    if(!appointments.has(message.category)&&!['interview_cancelled','offer','rejection'].includes(message.category))continue;
    const key=message.job_id?'job:'+message.job_id:thread_id?'thread:'+thread_id:null;
    if(key&&seen.has(key))continue;
    if(key)seen.add(key);
    if(appointments.has(message.category)&&Date.parse(message.interview_at)>now)upcoming.push(message);
  }
  return upcoming.sort((a,b)=>a.interview_at.localeCompare(b.interview_at));
}

async function trackedThreads(env,owner,sender,api) {
  const incoming=new Map();
  if(!sender)return {incoming,unavailable:false};
  const since=new Date(Date.now()-30*86400000).toISOString();
  const {results}=await env.DB.prepare(`SELECT job_id,provider_thread_id,receipt,updated_at FROM submission_attempts
    WHERE owner=? AND sender=? AND channel='email' AND status='accepted' AND provider_thread_id IS NOT NULL AND updated_at>?
    ORDER BY coalesce(thread_checked_at,''),updated_at LIMIT 6`).bind(owner,sender,since).all();
  const checks=await Promise.allSettled(results.map(async row=>{
    if(!/^[a-zA-Z0-9_-]{1,125}$/.test(row.provider_thread_id))return;
    try {
      const query=new URLSearchParams({format:'full',fields:'id,messages(id,threadId,labelIds,internalDate,snippet,payload(headers))'});
      const thread=await api('threads/'+row.provider_thread_id+'?'+query);
      if(thread.id!==row.provider_thread_id)return;
      for(const detail of (thread.messages||[]).slice(-6)) {
        if(detail.threadId!==row.provider_thread_id||detail.id===row.receipt||detail.labelIds?.some(label=>['SENT','DRAFT','SPAM','TRASH'].includes(label))||
          !/^[a-zA-Z0-9_-]{1,125}$/.test(detail.id)||Number(detail.internalDate)<Date.parse(row.updated_at)-60000)continue;
        incoming.set(detail.id,{detail,jobId:row.job_id});
      }
    } finally {
      await env.DB.prepare('UPDATE submission_attempts SET thread_checked_at=? WHERE owner=? AND job_id=?').bind(new Date().toISOString(),owner,row.job_id).run();
    }
  }));
  return {incoming,unavailable:checks.some(check=>check.status==='rejected')};
}

export async function scanGmail(env,owner,preference) {
  if(!gmailConfigured(env))return {newReplies:0,alerts:[],connected:false};
  const record=await env.DB.prepare('SELECT refresh_token,sender FROM gmail_connections WHERE owner=?').bind(owner).first();
  if(!record)return {newReplies:0,alerts:[],connected:false};
  const refresh_token=await decryptCv(record.refresh_token,secretOwner(owner),env.JH_CV_KEY);
  const {access_token}=await token(env,{grant_type:'refresh_token',refresh_token});
  if(!access_token)throw new Error('Gmail has to be reconnected.');
  const api=async path=>{
    const response=await fetch(mailbox+path,{headers:{Authorization:'Bearer '+access_token},redirect:'manual',signal:AbortSignal.timeout(7000)});
    if(!response.ok)throw new Error('The labeled Gmail inbox was unavailable.');
    return response.json();
  };
  const labels=await api('labels');
  const label=labels.labels?.find(row=>row.name===(preference.gmailLabel||'JobHunter'));
  const {incoming=new Map(),unavailable=false}=await trackedThreads(env,owner,record.sender,api);
  const tracked=(await env.DB.prepare('SELECT job_id,company,title FROM applications WHERE owner=? AND applied_at IS NOT NULL LIMIT 150').bind(owner).all()).results;
  const alerts=[];
  const unseen=new Set();
  let newReplies=0,pageToken='',limited=false;
  for(let page=0;label&&page<4;page++) {
    const params=new URLSearchParams({labelIds:label.id,maxResults:'18',q:'newer_than:14d'});
    if(pageToken)params.set('pageToken',pageToken);
    const batch=await api('messages?'+params);
    const ids=[...new Set((batch.messages||[]).slice(0,18).map(item=>item.id).filter(id=>/^[a-zA-Z0-9_-]{1,100}$/.test(id)))];
    if(ids.length) {
      const seen=await env.DB.prepare(`SELECT message_id FROM recruiter_messages WHERE owner=? AND message_id IN (${ids.map(()=>'?').join(',')})`).bind(owner,...ids).all();
      const seenIds=new Set(seen.results.map(row=>row.message_id));
      for(const id of ids)if(!seenIds.has(id))unseen.add(id);
    }
    pageToken=batch.nextPageToken||'';
    limited=unseen.size>18||!!pageToken;
    if(!pageToken||unseen.size>=18)break;
  }
  const ids=[...new Set([...incoming.keys(),...[...unseen].slice(0,18)])];
  const seen=ids.length?(await env.DB.prepare(`SELECT message_id FROM recruiter_messages WHERE owner=? AND message_id IN (${ids.map(()=>'?').join(',')})`).bind(owner,...ids).all()).results:[];
  const alreadySeen=new Set(seen.map(row=>row.message_id));
  for(const id of ids.filter(id=>!alreadySeen.has(id)).slice(0,24)) {
    const detail=unseen.has(id)?await api('messages/'+id+'?format=full'):incoming.get(id).detail;
    if(detail.labelIds?.some(value=>['SENT','DRAFT','TRASH','SPAM'].includes(value)))continue;
    const time=Number(detail.internalDate);
    if(!Number.isFinite(time)||time<=0)continue;
    const received=new Date(time).toISOString();
    const field=name=>detail.payload?.headers?.find(item=>item.name?.toLowerCase()===name)?.value||'';
    const sender=field('from').slice(0,300), subject=clean(field('subject'),300), snippet=clean(detail.snippet,1200);
    const found=await alertJobs({sender,html:mimeText(detail.payload,'text/html'),received});
    const inferred=categorize(subject,snippet);
    const appointment=!found.length&&appointments.has(inferred)?appointmentFrom(detail,subject+' '+snippet):null;
    const category=found.length?'alert':appointment?.cancelled?'interview_cancelled':
      inferred==='review'&&incoming.has(id)&&!suspicious(subject+' '+snippet)?'reply':inferred;
    const matches=tracked.filter(item=>has(subject+' '+sender+' '+snippet,item.title)&&has(subject+' '+sender+' '+snippet,item.company));
    const jobId=incoming.get(id)?.jobId||(matches.length===1?matches[0].job_id:null);
    const interview=appointment?.startsAt??null;
    for(const job of found) {
      await env.DB.prepare(`INSERT INTO private_jobs(owner,job_id,payload,expires_at) VALUES(?,?,?,?) ON CONFLICT(owner,job_id) DO UPDATE SET
        payload=CASE WHEN json_extract(private_jobs.payload,'$.viaGoogleAlert')=1 OR json_extract(private_jobs.payload,'$.source') LIKE 'Google Jobs%' THEN json_set(excluded.payload,'$.viaGoogleAlert',json('true')) ELSE excluded.payload END,
        expires_at=excluded.expires_at`)
        .bind(owner,job.id,JSON.stringify(job),time+15*86400000).run();
      alerts.push(job);
    }
    const saved=await env.DB.prepare('INSERT OR IGNORE INTO recruiter_messages VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(owner,id,String(detail.threadId||''),clean(sender,200),subject,category,received,interview,jobId).run();
    if(!saved.meta?.changes||category==='alert'||category==='review')continue;
    newReplies++;
    if(jobId&&recruitmentStatuses.includes(category))await env.DB.prepare("UPDATE applications SET status=?,reply_at=?,updated_at=? WHERE owner=? AND job_id=? AND (reply_at IS NULL OR reply_at<?) AND status<>'withdrawn'")
      .bind(category,received,new Date().toISOString(),owner,jobId,received).run();
  }
  return {newReplies,alerts,connected:true,limited,labelMissing:!label,threadUnavailable:unavailable};
}
