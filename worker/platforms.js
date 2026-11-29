import { clean } from './jobs.js';
import { suspicious } from './match.js';

const platforms=[
  {name:'Google Jobs',domain:'www.google.com',path:'/search',query:(q,place)=>({q:[q,place,'jobs'].filter(Boolean).join(' '),ibp:'htl;jobs'}),senders:['google.com'],targets:['google.com'],listing:/^\/search$/i},
  {name:'LinkedIn',domain:'www.linkedin.com',path:'/',senders:['linkedin.com'],targets:['linkedin.com'],listing:/^\/(?:comm\/)?jobs\/view\/(?:[^/]+-)?\d+\/?$/i},
  {name:'Indeed',domain:'www.indeed.com',path:'/jobs',query:(q,place)=>({q,l:place}),senders:['indeed.com','indeed.pk'],targets:['indeed.com','indeed.pk'],listing:/^\/(?:viewjob|rc\/clk)\/?$/i},
  {name:'Rozee.pk',domain:'www.rozee.pk',path:'/job/jsearch',senders:['rozee.pk'],targets:['rozee.pk'],listing:/\/(?:job\/(?!jsearch(?:\/|$)|search(?:\/|$))[^/]+|[^/]+-jobs-\d+)\/?$/i},
  {name:'Mustakbil',domain:'www.mustakbil.com',path:'/jobs/pakistan',query:q=>({keywords:q}),senders:['mustakbil.com'],targets:['mustakbil.com'],listing:/\/jobs\/job\/\d+/i},
  {name:'Glassdoor',domain:'www.glassdoor.com',path:'/',senders:['glassdoor.com','glassdoor.co.uk'],targets:['glassdoor.com','glassdoor.co.uk'],listing:/^(?:\/job-listing\/[^/]+\/?|\/job\/index\.htm)$/i}
];
const hostMatches=(host,allowed)=>allowed.some(domain=>host===domain||host.endsWith('.'+domain));
const entity=value=>String(value??'').replace(/&amp;/gi,'&').replace(/&#(?:38|x26);/gi,'&');
const idOf=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
const sourceKey=name=>({'Google Jobs':'google','LinkedIn':'linkedin','Indeed':'indeed','Glassdoor':'glassdoor','Rozee.pk':'rozee','Mustakbil':'mustakbil'})[name];
export const searchSources=[['all','All sources'],['employers','Employer feeds'],['indeed','Indeed'],['linkedin','LinkedIn'],['glassdoor','Glassdoor'],
  ['rozee','Rozee.pk'],['google','Google leads'],['career-sites','Company career sites'],['mustakbil','Mustakbil']];
const employerFeeds=new Set(['greenhouse','lever','ashby','smartrecruiters']);

export function jobSources(job) {
  const listed=String(job.source||'').split(' / ').map(sourceKey).filter(Boolean);
  if(employerFeeds.has(job.source))listed.push('employers','career-sites');
  if(job.source==='Company career site')listed.push('career-sites');
  if(job.viaGoogleAlert)listed.push('google');
  return [...new Set(listed)];
}

export function platformLinks(query='',place='') {
  const role=clean(query,80), location=clean(place,70);
  return platforms.map(p=>{
    const url=new URL(p.path,'https://'+p.domain);
    if(p.name==='Rozee.pk'&&role)url.pathname+='/q/'+encodeURIComponent(role)+'/';
    if(p.query)url.search=new URLSearchParams(p.query(role,location));
    return {id:sourceKey(p.name),name:p.name,url:url.href};
  });
}

export function platformDirectory(query,place,{indexed,indeed,authorizedForms}) {
  const sources=platformLinks(query,place).map(source=>({
    ...source,
    discovery:source.id==='google'?'google':source.id==='indeed'&&indeed?'indeed':indexed?'indexed':'alerts',
    application:source.id==='google'?'employer':source.id==='mustakbil'?'manual':'partner'
  }));
  return [...sources,{id:'career-sites',name:'Company career pages',url:null,discovery:'employer-feeds',
    application:authorizedForms?'authorized-forms':'employer-key'}];
}

function urlFor(value) {
  try {
    const url=new URL(entity(value));
    if(url.protocol!=='https:'||url.username||url.password||url.port||!url.hostname.includes('.')||url.hostname.endsWith('.local'))return null;
    if(!/\.[a-z][a-z0-9-]{1,62}$/i.test(url.hostname)||/\.(?:localhost|internal|home|lan|onion)$/i.test(url.hostname))return null;
    if(!hostMatches(url.hostname,['google.com'])||url.pathname!=='/search')url.hash='';
    for(const key of [...url.searchParams.keys()])if(/^(utm_|ref$|refid$|trackingid$|trk$)/i.test(key))url.searchParams.delete(key);
    return url;
  } catch {return null;}
}

const genericPath=/^(?:home|index(?:\.html?)?|job-search|search|results|openings|opportunities|categories|all|all-jobs|view-all|locations|about-us|benefits|teams|join-us|talent-community|login|sign-in|apply|apply-now)$/i;
function companyPosting(url) {
  if(hostMatches(url.hostname,['google.com','bing.com','yahoo.com','facebook.com','instagram.com','x.com','reddit.com','wa.me','t.me','bit.ly','tinyurl.com']))return false;
  const segments=url.pathname.split('/').filter(Boolean), last=segments.at(-1)||'';
  if(!last||genericPath.test(last))return false;
  if(hostMatches(url.hostname,['jobs.lever.co','jobs.ashbyhq.com','jobs.eu.lever.co']))return segments.length===2&&/^[a-f0-9-]{36}$/i.test(last);
  if(hostMatches(url.hostname,['job-boards.greenhouse.io','boards.greenhouse.io','boards.eu.greenhouse.io']))return /\/jobs\/\d+\/?$/i.test(url.pathname);
  if(hostMatches(url.hostname,['jobs.smartrecruiters.com']))return segments.length===2&&/^\d{8,}[-a-z0-9]*$/i.test(last);
  if(url.hostname==='apply.workable.com')return /^\/[a-z0-9-]+\/j\/[a-f0-9]{10}\/?$/i.test(url.pathname);
  if(hostMatches(url.hostname,['icims.com']))return /\/jobs\/\d+(?:\/[^/]+\/job)?\/?$/i.test(url.pathname);
  const careerPath=segments.slice(0,-1).some(part=>/^(?:careers?|jobs?|vacancies|positions|requisitions|job-openings|job-listings)$/i.test(part));
  const hiringHost=/^(?:careers?|jobs?|recruit(?:ing|ment)?)\./i.test(url.hostname);
  const roleSlug=/[a-z]{2,}[-_][a-z]{2,}/i.test(last)&&/\b(?:engineer|developer|analyst|manager|associate|specialist|designer|officer|intern|graduate|assistant|consultant|technician|coordinator|lead|director|accountant|recruiter|executive|teacher|nurse)\b/i.test(last.replace(/[_-]/g,' '));
  return (careerPath||hiringHost)&&(/\d{3,}/.test(last)||roleSlug);
}

function boardPosting(url,provider) {
  if(!hostMatches(url.hostname,provider.targets)||!provider.listing.test(url.pathname))return false;
  if(provider.name==='Indeed')return /^[a-z0-9]{1,32}$/i.test(url.searchParams.get('jk')||'');
  if(provider.name==='Glassdoor'&&/^\/job\/index\.htm$/i.test(url.pathname))return /^\d{6,20}$/.test(url.searchParams.get('jl')||'');
  if(provider.name==='Google Jobs')return [url.searchParams,new URLSearchParams(url.hash.slice(1))]
    .some(params=>/^[a-z0-9_=/+.-]{5,500}$/i.test(params.get('htidocid')||''));
  return true;
}

function normalizeBoardQuery(url,provider) {
  if(provider.name==='Google Jobs')return;
  if(provider.name==='LinkedIn') {
    const id=url.pathname.match(/\d+(?=\/?$)/)[0];
    url.hostname=provider.domain;
    url.pathname='/jobs/view/'+id;
  }
  if(provider.name==='Indeed')url.pathname='/viewjob';
  const identity=provider.name==='Indeed'?'jk':provider.name==='Glassdoor'?'jl':null;
  for(const param of [...url.searchParams.keys()])if(param!==identity)url.searchParams.delete(param);
}

function listingName(value, fallback) {
  const title=clean(value,165);
  if(!title||/^(?:apply(?: now)?|view(?: job| details)?|see job|learn more|job details|careers?|jobs?|open positions)$/i.test(title)||suspicious(title))return null;
  const split=title.split(/\s+(?:at|@|—|–|\|)\s+/i);
  return {title:split[0],company:split[1]||fallback};
}

function googlePosting(url) {
  if(url&&hostMatches(url.hostname,['google.com'])&&url.pathname==='/url')url=urlFor(url.searchParams.get('url')||url.searchParams.get('q'));
  if(!url)return null;
  const provider=platforms.find(p=>hostMatches(url.hostname,p.targets))||null;
  if(!(provider?boardPosting(url,provider):companyPosting(url)))return null;
  if(provider)normalizeBoardQuery(url,provider);
  return {url,provider};
}

export async function googleFeedJob({href,title,description,received}) {
  const posting=googlePosting(urlFor(href));
  const time=Date.parse(received),now=Date.now();
  if(!posting||!Number.isFinite(time)||time<now-15*86400000||time>now+86400000)return null;
  const {url,provider}=posting;
  const names=listingName(title,provider?provider.name+' listing':url.hostname.replace(/^www\./,''));
  const summary=clean(description,700);
  if(!names||closedListing.test(names.title+' '+summary)||suspicious(names.title+' '+summary))return null;
  return {id:'google-feed:'+await idOf(url.href),...names,description:summary,location:'',publish:null,discoveredAt:new Date(time).toISOString(),
    workplace:'unknown',url:url.href,source:provider?.name||'Company career site',viaGoogleAlert:true,discovery:'Google Search alert feed',verified:false};
}

export async function alertJobs({sender,html,received}) {
  const address=sender.match(/[^\s<>]+@([a-z0-9.-]+)(?:>|$)/i)?.[1]?.toLowerCase();
  const direct=platforms.find(p=>hostMatches(address||'',p.senders));
  const receivedAt=Date.parse(received);
  if(!direct||!Number.isFinite(receivedAt)||receivedAt<Date.now()-15*86400000)return [];
  const entries=new Map();
  for(const [,href,label] of [...html.slice(0,250000).matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']{1,2100})["'][^>]*>([\s\S]*?)<\/a>/gi)].slice(0,120)) {
    let url=urlFor(href), provider=direct;
    const viaGoogleAlert=direct.name==='Google Jobs';
    if(viaGoogleAlert) {
      const posting=googlePosting(url);
      if(!posting)continue;
      ({url,provider}=posting);
    } else {
      if(!url||!boardPosting(url,provider))continue;
      normalizeBoardQuery(url,provider);
    }
    const names=listingName(label,provider?provider.name+' listing':url.hostname.replace(/^www\./,''));
    if(!names)continue;
    entries.set(url.href,{id:'alert:'+await idOf(url.href),...names,location:'',description:'',publish:null,discoveredAt:received,workplace:'unknown',url:url.href,
      source:provider?.name||'Company career site',viaGoogleAlert,discovery:viaGoogleAlert?'Google Search alert':'Gmail job alert',verified:false});
    if(entries.size>=25)break;
  }
  return [...entries.values()];
}

export const hasJooble=env=>!!env.JH_JOOBLE_KEY&&/^(?:[a-z]{2}\.)?jooble\.org$/.test(env.JH_JOOBLE_HOST||'');
export const hasIndexedSearch=env=>!!env.JH_INDEX_SEARCH_KEY&&env.JH_INDEX_SEARCH_TERMS==='licensed-storage-and-display';

const queryPart=value=>clean(value,72).replace(/[^\p{L}\p{N} .+#-]/gu,' ').replace(/\b(?:AND|OR|NOT)\b/g,' ').replace(/\s+/g,' ').trim();
const closedListing=/\b(?:no longer accepting applications|this job is no longer available|applications (?:are |have )?closed|posting has expired)\b/i;
export const indexSearchSources=new Set(['all','linkedin','indeed','glassdoor','rozee','mustakbil','career-sites']);

export async function indexedJobs(env,preference,source='all') {
  if(!hasIndexedSearch(env))return {jobs:[],unavailable:[]};
  const role=queryPart(preference.roles?.[0]);
  if(!role)return {jobs:[],unavailable:[]};
  const location=queryPart(preference.locations?.[0]);
  const company={name:'Company career site',key:'career-sites'};
  const targets=[...platforms.filter(p=>p.name!=='Google Jobs').map(p=>({...p,key:sourceKey(p.name)})),company];
  const results=await Promise.allSettled(targets.filter(target=>source==='all'||source===target.key).map(async provider=>{
    try {
      const url=new URL('https://api.search.brave.com/res/v1/web/search');
      const qualifier=provider===company?'jobs careers apply':'jobs site:'+provider.targets[0];
      url.search=new URLSearchParams({q:[role,location,qualifier].filter(Boolean).join(' '),count:provider===company?'15':'8',freshness:'pm',text_decorations:'false',spellcheck:'false'});
      const response=await fetch(url,{headers:{Accept:'application/json','X-Subscription-Token':env.JH_INDEX_SEARCH_KEY},redirect:'manual',signal:AbortSignal.timeout(6000)});
      if(!response.ok)throw new Error();
      const data=await response.json();
      const entries=[];
      for(const row of (data.web?.results||[]).slice(0,provider===company?15:8)) {
        const listing=urlFor(row.url),description=clean(row.description,700);
        if(!listing)continue;
        if(provider===company?(platforms.some(board=>hostMatches(listing.hostname,board.targets))||!companyPosting(listing)):!boardPosting(listing,provider))continue;
        const names=listingName(row.title,provider===company?listing.hostname.replace(/^www\./,''):provider.name+' listing');
        if(!names||closedListing.test(names.title+' '+description)||suspicious(names.title+' '+description))continue;
        if(provider!==company)normalizeBoardQuery(listing,provider);
        entries.push({id:'index:'+await idOf(listing.href),...names,location:'',searchLocation:location,description,publish:null,workplace:'unknown',
          url:listing.href,source:provider.name,discovery:'licensed web index',verified:false});
      }
      return entries;
    } catch {throw new Error(provider.name);}
  }));
  return {jobs:results.flatMap(item=>item.status==='fulfilled'?item.value:[]),unavailable:results.flatMap(item=>item.status==='rejected'?[item.reason.message]:[])};
}

export async function syndicatedJobs(env,preference) {
  const keywords=clean(preference.roles?.[0],80);
  if(!keywords||!hasJooble(env))return [];
  const response=await fetch(`https://${env.JH_JOOBLE_HOST}/api/${encodeURIComponent(env.JH_JOOBLE_KEY)}`,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(7000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({keywords,location:clean(preference.locations?.[0],70),page:'1',ResultOnPage:25})});
  if(!response.ok)throw new Error('The licensed Jooble search was unavailable.');
  const data=await response.json();
  if(!Array.isArray(data.jobs))throw new Error('The licensed Jooble search returned an unexpected response.');
  const jobs=[];
  for(const row of data.jobs.slice(0,25)) {
    const title=clean(row.title), description=clean(row.snippet,1200), url=urlFor(row.link);
    if(!title||!url||suspicious(title+' '+description))continue;
    jobs.push({id:'jooble:'+await idOf(url.href),title,description,company:clean(row.company)||'Employer on listing',location:clean(row.location),
      publish:Number.isFinite(Date.parse(row.updated))?new Date(row.updated).toISOString():null,workplace:/\bremote\b/i.test(row.location||'')?'remote':'unknown',url:url.href,source:'Jooble',verified:false});
  }
  return jobs;
}
