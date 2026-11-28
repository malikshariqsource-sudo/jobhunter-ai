const publisherScript='https://plugins.indeed.com/publisher-plugin/main.js';
const httpsOrigin=value=>/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value||'')?value.toLowerCase():null;
const placementId=value=>/^[a-z0-9_-]{1,160}$/i.test(value||'');
const escapeHtml=value=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
const queryTerm=value=>String(value||'').replace(/[^\p{L}\p{N} ,.'+#-]/gu,' ').replace(/\s+/g,' ').trim().slice(0,85);

export function indeedPublisher(env) {
  const main=httpsOrigin(env.JH_PUBLIC_ORIGIN), origin=httpsOrigin(env.JH_INDEED_PUBLISHER_ORIGIN);
  if(!origin||!main||origin===main||!placementId(env.JH_INDEED_PUBLISHER_APP)||!placementId(env.JH_INDEED_PUBLISHER_PLACEMENT))return null;
  return {origin,main,app:env.JH_INDEED_PUBLISHER_APP,placement:env.JH_INDEED_PUBLISHER_PLACEMENT};
}

function html(config,role,location) {
  const parameters=new URLSearchParams({q:role,l:location});
  return `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Indeed job results</title><style>body{margin:0;padding:16px;color:#233432;background:#fff;font:15px system-ui,sans-serif}a{color:#234e3c}h1{font-size:18px}</style>
  <script src="/publisher-status.js" defer></script><script src="${publisherScript}" crossorigin defer></script>
  <main><h1>Matching jobs on Indeed</h1><p id="status" role="status">Loading jobs from Indeed.</p>
  <div id="results" data-indeed-plugin-type="job-search" data-indeed-partner-app-id="${config.app}" data-indeed-placement-id="${config.placement}"
    data-indeed-search-limit="10"${role?` data-indeed-search-what="${escapeHtml(role)}"`:''}${location?` data-indeed-search-where="${escapeHtml(location)}"`:''}></div>
  <p><a target="_blank" rel="noopener noreferrer" href="https://www.indeed.com/jobs?${escapeHtml(parameters.toString())}">Search on Indeed</a></p></main></html>`;
}

const script=`const status=document.querySelector('#status');
const unavailable=()=>{status.hidden=false;status.textContent='Indeed did not return results here. Try the link below.';};
const timer=setTimeout(unavailable,10000);
document.querySelector('#results').addEventListener('indeed-plugin-event',event=>{
  if(event.detail?.type!=='load')return;
  clearTimeout(timer);
  if(event.detail.payload?.success===true)status.hidden=true;
  else unavailable();
});`;

export function indeedPublisherPage(request,url,config) {
  const headers={'Cache-Control':'no-store','Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'strict-origin-when-cross-origin','Permissions-Policy':'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy':`default-src 'none'; script-src 'self' https://plugins.indeed.com; style-src 'unsafe-inline' https://plugins.indeed.com; img-src https: data:; connect-src https://*.indeed.com https://*.indeed.jp https://*.indeed.co.jp; frame-src https://*.indeed.com https://*.indeed.jp; base-uri 'none'; form-action 'none'; frame-ancestors ${config.main}`};
  if(request.method!=='GET')return new Response(null,{status:405,headers});
  if(url.pathname==='/publisher-status.js')return new Response(script,{headers:{...headers,'Content-Type':'text/javascript; charset=utf-8'}});
  if(url.pathname!=='/')return new Response(null,{status:404,headers});
  const role=queryTerm(url.searchParams.get('q')), location=queryTerm(url.searchParams.get('l'));
  if(!role&&!location)return new Response('Enter a role or location in JobHunter to search Indeed.',{status:400,headers});
  return new Response(html(config,role,location),{headers});
}
