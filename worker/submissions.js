import { openAttachment } from './cv.js';
import { ashbyDestination, ashbyOutcome, prepareAshby } from './ashby.js';
import { applicationMessage, emailApplicationRoutes, emailDestination } from './email-application.js';
import { gmailApplicationAccess, gmailConfigured, sendGmailMessage } from './gmail.js';

const template={first_name:['input_text','first'],last_name:['input_text','last'],email:['input_text','email'],phone:['input_text','phone'],
  resume:['input_file','resume'],resume_text:['textarea','text'],cover_letter:['input_file','letterFile'],cover_letter_text:['textarea','letter']};
const now=()=>new Date().toISOString();
const review=(env,owner,job,reason)=>env.DB.prepare(`INSERT INTO application_reviews(owner,job_id,company,title,url,reason,updated_at) VALUES(?,?,?,?,?,?,?)
  ON CONFLICT(owner,job_id) DO UPDATE SET reason=excluded.reason,updated_at=excluded.updated_at`).bind(owner,job.id,job.company,job.title,job.url,reason,now());

export function authorizedBoards(env) {
  const boards=new Map();
  for(const [provider,value] of [['greenhouse',env.JH_GREENHOUSE_AUTH],['ashby',env.JH_ASHBY_AUTH]]) {
    try {
      for(const [slug,entry] of Object.entries(JSON.parse(value||'{}'))) {
        if(/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(slug)&&entry?.permission==='employer-authorized'&&
          typeof entry.key==='string'&&/^[\x21-\x7e]{5,180}$/.test(entry.key)&&!entry.key.includes(':'))boards.set(provider+':'+slug.toLowerCase(),entry.key);
      }
    }catch{}
  }
  return boards;
}

export function ownForm(details,preference,cv,resume,letter) {
  if(!Array.isArray(details.questions)||!details.questions.length||details.location_questions?.length||details.demographic_questions?.questions?.length||
    details.compliance?.length||details.data_compliance?.length||details.include_ai_disclaimer||details.education_input_required||details.employment_input_required)return null;
  const form=new FormData(), used=new Set();
  const values={...preference,resume,text:cv,letter,letterFile:letter&&{blob:new Blob([letter],{type:'text/plain'}),name:'cover-letter.txt'}};
  for(const question of details.questions) {
    if(typeof question.required!=='boolean'||!Array.isArray(question.fields)||!question.fields.length)return null;
    const supported=question.fields.filter(field=>Object.hasOwn(template,field.name)&&template[field.name][0]===field.type)
      .sort((a,b)=>Number(b.type==='input_file')-Number(a.type==='input_file'));
    const field=supported.find(item=>!used.has(item.name)&&values[template[item.name][1]]);
    if(!field){if(question.required)return null;continue;}
    const value=values[template[field.name][1]];
    if(field.type==='input_file')form.set(field.name,value.blob,value.name);
    else form.set(field.name,value);
    used.add(field.name);
  }
  return ['first_name','last_name','email'].every(name=>used.has(name))&&['resume','resume_text'].some(name=>used.has(name))?form:null;
}

function destinationOf(job) {
  const ids=/^greenhouse:([a-z0-9_.-]+):(\d{1,20})$/i.exec(job.id);
  return ids?{provider:'greenhouse',board:ids[1].toLowerCase(),id:ids[2]}:ashbyDestination(job);
}

async function prepareGreenhouse({board,id},key,preference,cv,attachment,letter) {
  const url=`https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}`;
  const response=await fetch(url+'?questions=true',{redirect:'manual',signal:AbortSignal.timeout(6000)});
  if(!response.ok)return null;
  const form=ownForm(await response.json(),preference,cv,attachment,letter);
  return form?{url,headers:{Authorization:'Basic '+btoa(key+':')},form}:null;
}

function greenhouseOutcome(response,body) {
  if(response.ok&&(body?.success===true||body?.id||body?.application_id))return {status:'accepted',
    receipt:String(body.receipt||body.application_id||body.id||'Provider confirmed acceptance').slice(0,130)};
  return {status:[400,401,403,404,410,422].includes(response.status)?'review':'verify',receipt:null};
}

async function reserve(env,owner,job,p,run,date,cap,recipient,grant) {
  const channel=recipient?'email':'form';
  const result=await env.DB.prepare(`INSERT OR IGNORE INTO submission_attempts(owner,job_id,day,status,company,title,updated_at,channel,recipient,sender)
    SELECT ?,?,?,'sending',?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM profiles p WHERE p.owner=? AND p.daily=1 AND p.employment_confirmed=0 AND p.cv_updated=? AND p.preferences=?)
    AND EXISTS (SELECT 1 FROM automation_runs r WHERE r.id=? AND r.owner=? AND r.status='running')
    AND (? IS NULL OR EXISTS (SELECT 1 FROM gmail_connections g WHERE g.owner=? AND g.can_send=1 AND g.connected_at=? AND g.sender=?))
    AND (SELECT count(*) FROM submission_attempts WHERE owner=? AND day=?) < ?
    AND NOT EXISTS (SELECT 1 FROM applications WHERE owner=? AND (job_id=? OR (company=? COLLATE NOCASE AND title=? COLLATE NOCASE)) AND (applied_at IS NOT NULL OR status<>'saved'))
    AND NOT EXISTS (SELECT 1 FROM submission_attempts WHERE owner=? AND (job_id=? OR (company=? COLLATE NOCASE AND title=? COLLATE NOCASE)))`)
    .bind(owner,job.id,date,job.company,job.title,now(),channel,recipient,recipient?grant.sender:null,owner,p.cv_updated,p.preferences,run,owner,recipient,owner,grant?.connectedAt??null,grant?.sender??null,owner,date,cap,
      owner,job.id,job.company,job.title,owner,job.id,job.company,job.title).run();
  return result.meta?.changes===1;
}

export async function submitApplications(env,owner,p,run,date,matches,cv,preference) {
  const authorities=authorizedBoards(env), {email,autoApply,autoEmailApply}=preference;
  const routes=autoEmailApply&&gmailConfigured(env)?emailApplicationRoutes(env):new Map();
  const useForms=autoApply&&authorities.size>0&&/^\S+@\S+\.\S+$/.test(email||'');
  const result={sent:0,emailed:0,verify:0,review:0};
  if(!p.daily||(!useForms&&!routes.size)||!preference.first||!preference.last||!cv)return result;
  const candidates=matches.filter(job=>job.verified===true&&!job.stale&&job.score>=60&&!job.unknown?.length)
    .map(job=>({job,destination:emailDestination(job,routes)||(useForms?destinationOf(job):null)}))
    .filter(({destination})=>destination&&(destination.provider==='email'||authorities.has(destination.provider+':'+destination.board)));
  if(!candidates.length)return result;
  const {results:pending}=await env.DB.prepare(`WITH candidates AS (
    SELECT CAST(key AS INTEGER) AS rank,json_extract(value,'$.id') AS id,json_extract(value,'$.company') AS company,json_extract(value,'$.title') AS title
    FROM json_each(?)
  )
  SELECT c.rank FROM candidates c LEFT JOIN application_reviews r ON r.owner=? AND r.job_id=c.id
  WHERE NOT EXISTS (SELECT 1 FROM submission_attempts s WHERE s.owner=? AND (s.job_id=c.id OR (s.company=c.company COLLATE NOCASE AND s.title=c.title COLLATE NOCASE)))
  AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.owner=? AND (a.job_id=c.id OR (a.company=c.company COLLATE NOCASE AND a.title=c.title COLLATE NOCASE))
    AND (a.applied_at IS NOT NULL OR a.status<>'saved'))
  ORDER BY r.updated_at,c.rank LIMIT 5`).bind(JSON.stringify(candidates.map(({job:{id,company,title}})=>({id,company,title}))),owner,owner,owner).all();
  if(!pending.length)return result;
  const attachment=await openAttachment(p.cv_attachment,owner,env.JH_CV_KEY);
  const cap=Math.min(5,Math.max(1,Math.trunc(Number(preference.dailyCap))||3));
  let grant;
  for(const {rank} of pending) {
    if(result.sent+result.verify>=cap)break;
    const {job,destination}=candidates[rank];
    const emailRoute=destination.provider==='email',ashby=destination.provider==='ashby';
    const recipient=destination.recipient??null,key=authorities.get(destination.provider+':'+destination.board);
    const wrongFormat=destination.extension&&attachment&&!attachment.name.endsWith('.'+destination.extension);
    let prepared,raw;
    try {
      if(emailRoute&&attachment&&!wrongFormat) {
        if(grant===undefined)grant=await gmailApplicationAccess(env,owner).catch(()=>null);
        if(grant)raw=await applicationMessage(grant.sender,recipient,destination.subject,job.letter,attachment);
      } else if(!emailRoute)prepared=ashby?await prepareAshby(destination,key,preference,attachment):await prepareGreenhouse(destination,key,preference,cv,attachment,job.letter);
    }catch{}
    if(!prepared&&!raw){
      const reason=emailRoute?(!attachment?'Retain a CV attachment to enable email applications':wrongFormat?'Review the requested CV file format':
        !grant?'Connect Gmail with permission to send applications':'Review the listed email application instructions'):
        ashby&&!attachment?'Provide a CV attachment on the employer site':'Review the application form on the employer site';
      await review(env,owner,job,reason).run();
      result.review++;
      continue;
    }
    if(!await reserve(env,owner,job,p,run,date,cap,recipient,grant))continue;
    let status='verify',receipt=null,threadId=null;
    try {
      if(emailRoute)({status,receipt,threadId}=await sendGmailMessage(grant.accessToken,raw));
      else {
        const response=await fetch(prepared.url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(11000),headers:prepared.headers,body:prepared.form});
        const body=await response.json().catch(()=>null);
        ({status,receipt}=ashby?ashbyOutcome(response,body):greenhouseOutcome(response,body));
      }
    }catch{}
    const updated=now();
    const statements=[env.DB.prepare('UPDATE submission_attempts SET status=?,receipt=?,provider_thread_id=?,updated_at=? WHERE owner=? AND job_id=? AND status=\'sending\'')
      .bind(status,receipt,threadId,updated,owner,job.id)];
    if(status==='accepted')statements.push(env.DB.prepare(`INSERT INTO applications(owner,job_id,company,title,url,status,applied_at,updated_at)
      VALUES(?,?,?,?,?,'applied',?,?) ON CONFLICT(owner,job_id) DO UPDATE SET applied_at=coalesce(applications.applied_at,excluded.applied_at),
      status=CASE WHEN applications.status='saved' THEN 'applied' ELSE applications.status END,updated_at=excluded.updated_at`)
      .bind(owner,job.id,job.company,job.title,job.url,updated,updated));
    else statements.push(review(env,owner,job,status==='verify'?'Verify delivery before applying again':'Review the employer response before applying'));
    await env.DB.batch(statements);
    if(emailRoute&&status==='accepted')result.emailed++;
    result[status==='accepted'?'sent':status]++;
  }
  return result;
}
