const origin='https://api.ashbyhq.com';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function postingPath(value) {
  try {
    const url=new URL(value), parts=url.pathname.split('/').filter(Boolean);
    if(url.origin==='https://jobs.ashbyhq.com'&&!url.username&&!url.password&&parts.length===2&&
      /^[a-z0-9_.-]{1,100}$/i.test(parts[0])&&uuid.test(parts[1]))return parts.map(part=>part.toLowerCase());
  } catch {}
  return [];
}

export function ashbyDestination(job) {
  const board=/^ashby:([a-z0-9_.-]+):/i.exec(job.id)?.[1]?.toLowerCase();
  const [urlBoard,id]=postingPath(job.url);
  return board&&board===urlBoard?{provider:'ashby',board,id}:null;
}

export async function prepareAshby({board,id},key,preference,attachment) {
  if(!attachment)return null;
  const auth={Authorization:'Basic '+btoa(key+':'),Accept:'application/json; version=1'};
  const response=await fetch(origin+'/jobPosting.info',{method:'POST',redirect:'manual',signal:AbortSignal.timeout(6000),
    headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({jobPostingId:id,includeUnpublishedJobPostings:false})});
  if(!response.ok)return null;
  const body=await response.json(), posting=body.results;
  if(body.success!==true||posting?.status!=='Published'||posting.isListed!==true||posting.id?.toLowerCase()!==id)return null;
  const [currentBoard,currentId]=postingPath(posting.externalLink);
  if(currentBoard!==board||currentId!==id||!Array.isArray(posting.surveyFormDefinitions)||posting.surveyFormDefinitions.some(survey=>survey?.isArchived!==true))return null;

  const sections=posting.applicationFormDefinition?.sections;
  if(!Array.isArray(sections)||!sections.length||sections.some(section=>!Array.isArray(section?.fields)))return null;
  const fields=sections.flatMap(section=>section.fields), submissions=new Map();
  const known={_systemfield_name:['String',`${preference.first} ${preference.last}`],_systemfield_email:['Email',preference.email],
    _systemfield_resume:['File','resume_1']};
  for(const entry of fields) {
    const {field,isRequired}=entry??{};
    if(typeof field?.path!=='string'||typeof field.type!=='string'||typeof isRequired!=='boolean'||submissions.has(field.path))return null;
    const [type,value]=Object.hasOwn(known,field.path)?known[field.path]:[];
    if(type!==field.type||!value){if(isRequired)return null;continue;}
    submissions.set(field.path,value);
  }
  if(submissions.size!==3)return null;

  const form=new FormData();
  form.set('jobPostingId',id);
  form.set('applicationForm',JSON.stringify({fieldSubmissions:[...submissions].map(([path,value])=>({path,value}))}));
  form.set('resume_1',attachment.blob,attachment.name);
  form.set('utmData',JSON.stringify({utm_source:'JobHunter AI'}));
  return {url:origin+'/applicationForm.submit',headers:auth,form};
}

export function ashbyOutcome(response,body) {
  const result=body?.results;
  const blocked=result?.formMessages?.blocked;
  const receipt=result?.submittedFormInstance?.id;
  if(response.ok&&body?.success===true&&blocked===false&&uuid.test(receipt))return {status:'accepted',receipt};
  if(blocked===true||(body?.success===false&&response.ok)||[400,401,403,404,410,422].includes(response.status))return {status:'review',receipt:null};
  return {status:'verify',receipt:null};
}
