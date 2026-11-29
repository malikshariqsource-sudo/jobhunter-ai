import { suspicious } from './match.js';
import { emailInstruction } from './email-application.js';

const feeds = [
  ['greenhouse','canonical','Canonical'],['greenhouse','stripe','Stripe'],
  ['greenhouse','gomotive','Motive'],['greenhouse','careem','Careem'],['greenhouse','knowledgecity','KnowledgeCity'],
  ['lever','palantir','Palantir'],['lever','smart-working-solutions','Smart Working Solutions'],
  ['ashby','ashby','Ashby'],['ashby','notion','Notion'],
  ['smartrecruiters','BoschGroup','Bosch'],['smartrecruiters','SoftpersInteractive','Softpers Interactive']
];
const sourceHosts={greenhouse:['boards.greenhouse.io','job-boards.greenhouse.io'],lever:['jobs.lever.co'],ashby:['jobs.ashbyhq.com'],smartrecruiters:['jobs.smartrecruiters.com']};
const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ','#39':"'"};
export const clean = (value,limit=200)=>String(value??'').replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi,(_,name)=>entities[name.toLowerCase()])
  .replace(/<[^>]*>/g,' ').replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,limit);
const normalizeDate=value=>Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;

function compensation(item,kind) {
  let value;
  if(kind==='lever')value=item.salaryRange;
  if(kind==='ashby'&&Array.isArray(item.compensation?.summaryComponents)) {
    const components=item.compensation.summaryComponents.filter(row=>row?.compensationType==='Salary');
    if(components.length===1) {
      const {currencyCode,minValue,maxValue,interval}=components[0];
      value={currency:currencyCode,min:minValue,max:maxValue,interval};
    }
  }
  const period=/^(?:(?:1|per)[ -])?(year|month|hour)s?$/i.exec(value?.interval||'')?.[1]?.toLowerCase();
  if(!period||!/^[A-Z]{3}$/.test(value.currency)||!Number.isFinite(value.max)||value.max<=0)return null;
  const min=Number.isFinite(value.min)&&value.min>0&&value.min<=value.max?value.min:null;
  return {currency:value.currency,min,max:value.max,period};
}

function listing(item,kind,board,company) {
  if(!item || typeof item!=='object' || Array.isArray(item))return null;
  if(kind==='ashby'&&item.isListed===false)return null;
  const title = clean(item.title || item.text);
  const location = clean(item.location?.name || item.location || item.categories?.location || item.locationName);
  const body=item.content||item.descriptionPlain||item.description||item.descriptionHtml||'';
  const fullText=body+'\n'+(item.additionalPlain||item.additional||'');
  const description = clean(fullText,1700);
  const identifier = String(item.id || item.jobUrl || '').slice(0,250);
  const publish = normalizeDate(item.publishedAt || item.updated_at || (item.createdAt?new Date(item.createdAt):undefined));
  const deadline=normalizeDate(item.applicationDeadline||item.validThrough);
  let url;
  try {url=new URL(item.absolute_url||item.hostedUrl||item.jobUrl);} catch {return null;}
  if (!sourceHosts[kind].includes(url.hostname) || url.protocol!=='https:' || !title || !identifier || suspicious(title+' '+clean(fullText,25000))) return null;
  if (publish && (Date.parse(publish)>Date.now()+86400000 || Date.parse(publish)<Date.now()-90*86400000)) return null;
  if(deadline&&Date.parse(deadline)<Date.now())return null;
  url.search='';url.hash='';
  const type=clean(item.workplaceType || item.workplace_type || location).toLowerCase();
  const workplace=item.isRemote===true || /remote/.test(type)?'remote':/hybrid/.test(type)?'hybrid':/onsite|on-site|in-office/.test(type)?'onsite':'unknown';
  const salary=compensation(item,kind);
  return {id:kind+':'+board+':'+identifier,title,company,location,description,publish,workplace,url:url.href,source:kind,verified:true,
    ...(salary?{data:{salary}}:{}),emailApplication:emailInstruction(fullText)};
}

function boards(env) {
  let custom=[];
  try{custom=JSON.parse(env.JH_PUBLIC_BOARDS||'[]');}catch{}
  if(!Array.isArray(custom))return feeds;
  const map=new Map(feeds.map(row=>[row[0]+':'+row[1],row]));
  for(const item of custom.slice(0,24))if(Object.hasOwn(sourceHosts,item?.kind)&&/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(item.board||'')&&clean(item.company))
    map.set(item.kind+':'+item.board,[item.kind,item.board,clean(item.company)]);
  return [...map.values()];
}

async function readFeed([kind,board,company]) {
  const smartBase='https://api.smartrecruiters.com/v1/companies/'+board+'/postings';
  const endpoints = {
    greenhouse:'https://boards-api.greenhouse.io/v1/boards/'+board+'/jobs?content=true',
    lever:'https://api.lever.co/v0/postings/'+board+'?mode=json',
    ashby:'https://api.ashbyhq.com/posting-api/job-board/'+board+'?includeCompensation=true',
    smartrecruiters:smartBase+'?limit=5'
  };
  const response=await fetch(endpoints[kind],{headers:{Accept:'application/json'},signal:AbortSignal.timeout(6500)});
  if(!response.ok) throw new Error('Feed could not be read.');
  const result=await response.json();
  if(kind==='smartrecruiters') {
    if(!Array.isArray(result?.content))throw new Error('Unsupported listing format.');
    const rows=await Promise.allSettled(result.content.slice(0,5).filter(item=>/^\d{1,24}$/.test(item?.id)).map(async item=>{
      const details=await fetch(smartBase+'/'+item.id,{redirect:'manual',headers:{Accept:'application/json'},signal:AbortSignal.timeout(5500)});
      if(!details.ok)throw new Error('Posting details were unavailable.');
      const full=await details.json(),location=full.location||item.location||{};
      const sections=full.jobAd?.sections;
      return listing({id:item.id,title:item.name,jobUrl:full.postingUrl,description:[sections?.jobDescription?.text,sections?.qualifications?.text,sections?.additionalInformation?.text].filter(Boolean).join('\n'),
        location:location.fullLocation||[location.city,location.country].filter(Boolean).join(', '),publishedAt:item.releasedDate,
        workplaceType:location.remote?'remote':location.hybrid?'hybrid':'unknown'},kind,board,company);
    }));
    const jobs=rows.flatMap(row=>row.status==='fulfilled'&&row.value?[row.value]:[]);
    if (!jobs.length&&rows.some(row=>row.status==='rejected'))throw new Error('Posting details were unavailable.');
    return jobs;
  }
  const list=kind==='lever'?result:result?.jobs;
  if(!Array.isArray(list)) throw new Error('Unsupported listing format.');
  return list.map(item=>listing(item,kind,board,company)).filter(Boolean)
    .sort((a,b)=>String(b.publish||'').localeCompare(String(a.publish||''))).slice(0,160);
}

function cachedJobs(row) {
  if(!row)return null;
  try {
    const jobs=JSON.parse(row.payload);
    if(!Array.isArray(jobs)||!jobs.every(job=>job&&typeof job==='object'&&typeof job.id==='string'&&typeof job.title==='string'&&typeof job.company==='string'&&typeof job.url==='string'))return null;
    return jobs;
  } catch {return null;}
}

export async function jobCatalog(env,{preferFresh=false}={}) {
  const records=(await env.DB.prepare('SELECT feed,payload,fetched_at FROM feed_cache').all()).results;
  const previous=new Map(records.map(row=>[row.feed,row]));
  const now=Date.now();
  const maxAge=(preferFresh?1:5)*60000;
  const results=await Promise.all(boards(env).map(async feed=>{
    const key=feed[0]+':'+feed[1], cached=previous.get(key), parsed=cachedJobs(cached);
    if(parsed && now-cached.fetched_at<maxAge) return {jobs:parsed.map(job=>({...job,verified:true})),at:cached.fetched_at};
    try {
      const jobs=await readFeed(feed);
      await env.DB.prepare('INSERT INTO feed_cache(feed,payload,fetched_at) VALUES(?,?,?) ON CONFLICT(feed) DO UPDATE SET payload=excluded.payload,fetched_at=excluded.fetched_at')
        .bind(key,JSON.stringify(jobs),now).run();
      return {jobs,at:now};
    } catch {
      if(parsed && now-cached.fetched_at<2*86400000) return {jobs:parsed.map(job=>({...job,stale:true})),at:cached.fetched_at,stale:true};
      return {jobs:[],at:0,stale:true};
    }
  }));
  const seen=new Set();
  const jobs=results.flatMap(result=>result.jobs).filter(job=>{
    const key=[job.company,job.title,job.location].join('|').toLowerCase();
    if(seen.has(key)) return false;
    seen.add(key);return true;
  }).sort((a,b)=>String(b.publish||'').localeCompare(String(a.publish||'')));
  return {jobs,updated:Math.max(...results.map(result=>result.at)),available:results.filter(result=>result.at).length,stale:results.filter(result=>result.stale).length};
}
