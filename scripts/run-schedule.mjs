const origin=new URL(process.env.JOBHUNTER_ORIGIN||'https://localhost');
const token=process.env.JOBHUNTER_CRON_TOKEN||'';
if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash||origin.hostname==='localhost'||token.length<32)
  throw new Error('Configure the deployed JOBHUNTER_ORIGIN variable and JOBHUNTER_CRON_TOKEN secret.');

const url=new URL('/api/internal/automation',origin);
let processed=0, failures=0;
for(let batch=0;batch<150;batch++) {
  const response=await fetch(url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(150000),headers:{Authorization:'Bearer '+token}});
  if(!response.ok)throw new Error(`JobHunter scheduler returned HTTP ${response.status}.`);
  const value=await response.json();
  if(typeof value.remaining!=='boolean'||!Number.isSafeInteger(value.processed)||!Number.isSafeInteger(value.failed))
    throw new Error('The JobHunter scheduler returned invalid progress.');
  processed+=value.processed;
  failures+=value.failed;
  if(!value.remaining) {
    console.log(`${value.day}: ${processed} account runs completed, ${failures} failed attempts.`);
    if(failures)process.exitCode=1;
    break;
  }
  if(batch===149)throw new Error('The daily queue still has work after this run reached its batch limit.');
}
