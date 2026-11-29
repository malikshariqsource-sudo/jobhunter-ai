import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFile, readdir } from 'node:fs/promises';
import { zipSync } from 'fflate';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker from '../dist/server/index.js';
import standalone from '../dist/cloudflare/index.js';
import { cvText, encryptCv } from '../worker/cv.js';
import { reportPdf } from '../worker/pdf.js';
import { alertJobs, platformLinks } from '../worker/platforms.js';
import { emailApplicationRoutes, emailDestination, emailInstruction } from '../worker/email-application.js';

const origin='https://example.test';
const enc=new TextEncoder();
const fixture='RPA Automation Developer with six projects in UiPath, SQL, Python, and Orchestrator. Bachelor degree.';
const job={id:'greenhouse:canonical:qa1',title:'RPA Automation Developer',company:'Example QA Employer',location:'Lahore, Pakistan',
  description:'UiPath, Python, SQL and Orchestrator. Bachelor degree.',publish:new Date().toISOString(),
  workplace:'remote',source:'greenhouse',url:'https://job-boards.greenhouse.io/canonical/jobs/123'};

test('Worker fetches avoid the redirect:error option unsupported by Cloudflare Workers',async()=>{
  const directory=new URL('../worker/',import.meta.url);
  for(const entry of await readdir(directory)) {
    if(!entry.endsWith('.js'))continue;
    const source=await readFile(new URL(entry,directory),'utf8');
    assert.doesNotMatch(source,/redirect:\s*['"]error['"]/,entry);
  }
});

async function environment() {
  const db=new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('../drizzle/0000_workspace.sql',import.meta.url),'utf8'));
  db.exec(await readFile(new URL('../drizzle/0001_hosted_automation.sql',import.meta.url),'utf8'));
  db.exec(await readFile(new URL('../drizzle/0002_cv_first.sql',import.meta.url),'utf8'));
  db.exec(await readFile(new URL('../drizzle/0003_email_applications.sql',import.meta.url),'utf8'));
  db.exec(await readFile(new URL('../drizzle/0004_daily_delivery.sql',import.meta.url),'utf8'));
  db.exec(await readFile(new URL('../drizzle/0005_google_alert_feed.sql',import.meta.url),'utf8'));
  db.exec(await readFile(new URL('../drizzle/0006_web_auth.sql',import.meta.url),'utf8'));
  const binding={prepare(sql){return call([]);function call(values){return {
    bind:(...params)=>call(params),all:async()=>({results:db.prepare(sql).all(...values)}),
    first:async()=>db.prepare(sql).get(...values),run:async()=>{
      const statement=db.prepare(sql);
      if(/\bRETURNING\b/i.test(sql)) {
        const results=statement.all(...values);
        return {results,meta:{changes:results.length}};
      }
      return {meta:{changes:Number(statement.run(...values).changes)}};
    }};}},
    async batch(statements){db.exec('BEGIN');try{const result=[];for(const statement of statements)result.push(await statement.run());db.exec('COMMIT');return result;}
      catch(error){db.exec('ROLLBACK');throw error;}}};
  for (const feed of ['greenhouse:canonical','greenhouse:stripe','greenhouse:gomotive','greenhouse:careem','greenhouse:knowledgecity',
    'lever:palantir','lever:smart-working-solutions','ashby:ashby','ashby:notion','smartrecruiters:BoschGroup','smartrecruiters:SoftpersInteractive'])
    db.prepare('INSERT INTO feed_cache VALUES(?,?,?)').run(feed,JSON.stringify(feed==='greenhouse:canonical'?[job]:[]),Date.now());
  const env={DB:binding,JH_CV_KEY:Buffer.alloc(32,9).toString('base64'),JH_OPERATOR_EMAIL:'owner@example.test',JH_CRON_TOKEN:'test-only-scheduler-token-long-enough'};
  return {env,db};
}

function hit(env,path,{user,method='GET',data,contentType='application/json',from=origin,extra={},ctx}={}) {
  const headers={Origin:from,'Content-Type':contentType,...extra};
  if(user){headers['oai-authenticated-user-id']=user;headers['oai-authenticated-user-email']=user+'@example.test';}
  if(contentType==='text/plain')headers['X-Filename']='sample.txt';
  return worker.fetch(new Request(origin+path,{method,headers,body:data===undefined?undefined:contentType==='application/json'?JSON.stringify(data):data}),env,ctx);
}

test('Cloudflare signs in with Google and rejects spoofing, replay and cross-site sign-out',async t=>{
  const {env,db}=await environment();
  Object.assign(env,{JH_PUBLIC_ORIGIN:origin,JH_LOGIN_CLIENT_ID:'jobhunter-login.example',JH_LOGIN_CLIENT_SECRET:'controlled-test-secret'});
  const app=(path,options)=>standalone.fetch(new Request(origin+path,options),env);
  const forged={'oai-authenticated-user-id':'other','oai-authenticated-user-email':'other@example.test'};
  assert.equal((await app('/api/workspace',{headers:forged})).status,401);
  assert.doesNotMatch(await (await app('/')).text(),/chatgpt/i);
  assert.equal((await app('/auth/sign-in')).status,303);
  assert.equal((await standalone.fetch(new Request('https://wrong.example/auth/sign-in'),env)).status,503);

  const {privateKey,publicKey}=await generateKeyPair('RS256',{extractable:true});
  const signingKey={...await exportJWK(publicKey),kid:'test-signing-key',alg:'RS256'};
  let responseIdentity;
  let remoteCalls=0;
  const liveFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=liveFetch;});
  globalThis.fetch=async (input,options)=>{
    const url=String(input);
    if(url==='https://www.googleapis.com/oauth2/v3/certs')return Response.json({keys:[signingKey]});
    if(url==='https://oauth2.googleapis.com/token') {
      remoteCalls++;
      const params=new URLSearchParams(options.body);
      assert.equal(params.get('client_secret'),env.JH_LOGIN_CLIENT_SECRET);
      assert.equal(params.get('redirect_uri'),origin+'/auth/google/callback');
      assert.match(params.get('code_verifier'),/^[A-Za-z0-9_-]{43}$/);
      assert.equal(options.headers['Content-Type'],'application/x-www-form-urlencoded');
      assert.equal(options.redirect,'manual');
      if(params.get('code')==='invalid-code')return Response.json({error:'invalid_grant'},{status:400});
      if(params.get('code')==='wrong-client')return Response.json({error:'invalid_client'},{status:401});
      if(params.get('code')==='redirect-mismatch')return Response.json({error:'redirect_uri_mismatch'},{status:400});
      if(params.get('code')==='token-timeout')throw Object.assign(new Error('token exchange timed out'),{name:'TimeoutError'});
      const idToken=await new SignJWT(responseIdentity.claims).setProtectedHeader({alg:'RS256',kid:signingKey.kid})
        .setIssuer('https://accounts.google.com').setAudience(responseIdentity.audience).setIssuedAt().setExpirationTime('2m').sign(privateKey);
      return Response.json({id_token:idToken});
    }
    throw new Error(`Unexpected network call in Cloudflare authentication test: ${url}`);
  };
  async function start(returnTo, browserCookie) {
    const response=await app('/auth/sign-in?return_to='+encodeURIComponent(returnTo),
      browserCookie?{headers:{Cookie:browserCookie}}:undefined);
    assert.equal(response.status,303);
    const authorize=new URL(response.headers.get('Location'));
    assert.equal(authorize.origin,'https://accounts.google.com');
    assert.equal(authorize.searchParams.get('scope'),'openid email');
    assert.equal(authorize.searchParams.get('code_challenge_method'),'S256');
    assert.match(authorize.searchParams.get('code_challenge'),/^[A-Za-z0-9_-]{43}$/);
    const cookie=response.headers.getSetCookie()[0];
    assert.match(cookie,/^__Host-jh_login=.*; HttpOnly; Secure; SameSite=Lax$/);
    assert.notEqual(cookie.split(';')[0].split('=')[1],authorize.searchParams.get('state'));
    return {cookie:cookie.split(';')[0],nonce:authorize.searchParams.get('nonce'),
      callback:'/auth/google/callback?code=fixture&state='+authorize.searchParams.get('state')};
  }
  function loginAs(attempt,sub,email,audience=env.JH_LOGIN_CLIENT_ID,verified=true) {
    responseIdentity={claims:{nonce:attempt.nonce,sub,email,email_verified:verified},audience};
    return app(attempt.callback,{headers:{Cookie:attempt.cookie}});
  }

  const attempt=await start('/#automation');
  assert.equal((await app(attempt.callback)).status,400);
  assert.equal(remoteCalls,0);
  const loggedIn=await loginAs(attempt,'first-account','candidate@example.test');
  assert.equal(loggedIn.status,303);
  assert.equal(loggedIn.headers.get('Location'),'/#automation');
  const sessionHeader=loggedIn.headers.getSetCookie().find(value=>value.startsWith('__Host-jh_session='));
  assert.match(sessionHeader,/^__Host-jh_session=.*; HttpOnly; Secure; SameSite=Lax$/);
  const session=sessionHeader.split(';')[0];
  assert.equal((await loginAs(attempt,'first-account','candidate@example.test')).status,400);
  assert.equal(remoteCalls,1);

  const otherAttempt=await start('https://unrelated.example/path');
  const second=await loginAs(otherAttempt,'second-account','second@example.test');
  assert.equal(second.headers.get('Location'),'/#jobs');
  const secondSession=second.headers.getSetCookie().find(value=>value.startsWith('__Host-jh_session=')).split(';')[0];
  assert.equal((await loginAs(await start('/#jobs'),'bad-client','bad@example.test','wrong-client')).status,400);
  assert.equal((await loginAs(await start('/#jobs'),'unverified','bad@example.test',env.JH_LOGIN_CLIENT_ID,false)).status,400);
  const activeHeaders={...forged,Cookie:session,Origin:origin};
  const uploaded=await app('/api/cv',{method:'POST',headers:{...activeHeaders,'X-Filename':'sample.txt','Content-Type':'text/plain'},body:fixture});
  assert.equal(uploaded.status,200);
  assert.ok((await (await app('/api/workspace',{headers:activeHeaders})).json()).cvUpdated);
  assert.equal((await (await app('/api/workspace',{headers:{Cookie:secondSession}})).json()).cvUpdated,null);
  assert.equal(db.prepare('SELECT owner FROM profiles').get().owner,'google:first-account');
  assert.ok(db.prepare('SELECT token_hash FROM web_sessions').all().every(row=>!session.includes(row.token_hash)));
  assert.equal((await app('/api/internal/automation',{method:'POST',headers:activeHeaders})).status,401);
  assert.equal((await app('/api/internal/automation',{method:'POST',headers:{Authorization:`Bearer ${env.JH_CRON_TOKEN}`}})).status,200);

  assert.equal((await app('/auth/sign-out',{method:'POST',headers:{...activeHeaders,Origin:'https://unrelated.example'}})).status,403);
  assert.equal((await app('/api/workspace',{headers:activeHeaders})).status,200);
  assert.equal((await app('/auth/sign-out',{method:'POST',headers:activeHeaders})).status,303);
  assert.equal((await app('/api/workspace',{headers:activeHeaders})).status,401);
  db.prepare('UPDATE web_sessions SET expires_at=? WHERE owner=?').run(Date.now()-1000,'google:second-account');
  assert.equal((await app('/api/workspace',{headers:{Cookie:secondSession}})).status,401);

  const firstTab=await start('/#profile');
  const secondTab=await start('/#tracker',firstTab.cookie);
  assert.equal(secondTab.cookie,firstTab.cookie);
  const separateBrowser=await start('/#jobs');
  assert.equal((await app(firstTab.callback,{headers:{Cookie:separateBrowser.cookie}})).status,400);
  const cancelled=await app(secondTab.callback.replace('code=fixture','error=access_denied'),{headers:{Cookie:secondTab.cookie}});
  assert.equal(cancelled.status,400);
  assert.equal(cancelled.headers.has('Set-Cookie'),false);
  assert.match(await cancelled.text(),/Google sign-in was cancelled/);
  const fromFirstTab=await loginAs(firstTab,'first-account','candidate@example.test');
  assert.equal(fromFirstTab.status,303);
  assert.equal(fromFirstTab.headers.get('Location'),'/#profile');
  assert.equal(fromFirstTab.headers.getSetCookie().length,1);
  const fromSecondTab=await loginAs(secondTab,'second-account','second@example.test');
  assert.equal(fromSecondTab.status,400);

  const invalidCode=await start('/#automation');
  const declined=await app(invalidCode.callback.replace('code=fixture','code=invalid-code'),{headers:{Cookie:invalidCode.cookie}});
  assert.equal(declined.status,400);
  assert.match(await declined.text(),/Google declined this sign-in code/);
  const badConfig=await start('/#jobs');
  const unavailable=await app(badConfig.callback.replace('code=fixture','code=wrong-client'),{headers:{Cookie:badConfig.cookie}});
  assert.equal(unavailable.status,503);
  const unavailablePage=await unavailable.text();
  assert.match(unavailablePage,/Google rejected JobHunter/);
  assert.match(unavailablePage,/Reference: google_invalid_client/);

  const badRedirect=await start('/#jobs');
  const mismatch=await app(badRedirect.callback.replace('code=fixture','code=redirect-mismatch'),{headers:{Cookie:badRedirect.cookie}});
  assert.equal(mismatch.status,503);
  assert.match(await mismatch.text(),/Reference: google_redirect_mismatch/);

  const slowToken=await start('/#jobs');
  const timedOut=await app(slowToken.callback.replace('code=fixture','code=token-timeout'),{headers:{Cookie:slowToken.cookie}});
  assert.equal(timedOut.status,503);
  assert.match(await timedOut.text(),/Reference: google_token_timeout/);
});

test('the Sites authentication bridge keeps its existing identity and restricts return paths',async()=>{
  const signIn=await hit({},'/auth/sign-in?return_to=%2F%23sources');
  assert.equal(signIn.headers.get('Location'),'/signin-with-chatgpt?return_to=%2F%23sources');
  const offsite=await hit({},'/auth/sign-in?return_to=https%3A%2F%2Fother.example');
  assert.equal(offsite.headers.get('Location'),'/signin-with-chatgpt?return_to=%2F%23jobs');
  assert.equal((await hit({},'/auth/sign-out',{method:'POST',from:'https://elsewhere.test'})).status,403);
  assert.equal((await hit({},'/auth/sign-out',{method:'POST'})).headers.get('Location'),'/signout-with-chatgpt?return_to=%2F');
});

test('the Cloudflare schedule runs once per active workspace and respects paused and hired profiles',async()=>{
  const {env,db}=await environment();
  delete env.JH_CRON_TOKEN;
  delete env.JH_OPERATOR_EMAIL;
  const session=()=>standalone.fetch(new Request(origin+'/api/session'),env).then(response=>response.json());
  const waits=[];
  const tick=async()=>{
    standalone.scheduled({cron:'* 16-18 * * *'},env,{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits.splice(0));
  };
  assert.equal((await session()).dailyEnabled,false);
  await tick();
  assert.equal(db.prepare('SELECT count(*) AS count FROM automation_health').get().count,0);

  env.JH_CLOUDFLARE_CRON='1';
  const cv=await encryptCv(fixture,'google:active',env.JH_CV_KEY);
  const seed=db.prepare('INSERT INTO profiles(owner,cv,cv_updated,daily,employment_confirmed) VALUES(?,?,?,?,?)');
  const updated=new Date().toISOString();
  seed.run('google:active',cv,updated,1,0);
  seed.run('google:paused',null,null,0,0);
  seed.run('google:hired',null,null,1,1);
  assert.equal((await session()).dailyEnabled,true);
  await tick();
  await tick();
  assert.deepEqual(db.prepare('SELECT owner FROM daily_reports').all().map(row=>row.owner),['google:active']);
  const run=db.prepare('SELECT trigger,status FROM automation_runs').all();
  assert.deepEqual(run.map(row=>[row.trigger,row.status]),[['scheduled','complete']]);
  assert.ok(db.prepare('SELECT last_contact FROM automation_health WHERE id=1').get()?.last_contact);
});

test('the public app links directly to automation and serves its standalone phone app assets',async()=>{
  const homepage=await (await hit({},'/')).text();
  assert.match(homepage,/<link rel="manifest" href="\/app\.webmanifest">/);
  assert.equal((homepage.match(/href="#automation" data-page="automation"/g)||[]).length,2);
  const manifest=await hit({},'/app.webmanifest');
  assert.match(manifest.headers.get('content-type'),/^application\/manifest\+json/);
  const install=await manifest.json();
  assert.equal(install.display,'standalone');
  assert.ok(install.shortcuts.some(shortcut=>shortcut.url==='/#automation'));
  for(const size of [192,512]) {
    const icon=install.icons.find(candidate=>candidate.sizes===`${size}x${size}`);
    const response=await hit({},icon.src);
    assert.equal(response.headers.get('content-type'),'image/png');
    const dimensions=new DataView(await response.arrayBuffer());
    assert.equal(dimensions.getUint32(16),size);
    assert.equal(dimensions.getUint32(20),size);
  }
});

test('public discovery and private CV matching, tracking and PDFs',async()=>{
  const {env,db}=await environment();
  assert.equal((await hit(env,'/api/workspace')).status,401);
  assert.equal((await (await hit(env,'/api/jobs?place=Lahore&remote=1')).json()).total,1);
  assert.equal((await (await hit(env,'/api/jobs?source=career-sites')).json()).total,1);
  assert.equal((await hit(env,'/api/profile',{user:'a',method:'POST',from:'https://elsewhere.test',data:{}})).status,403);
  assert.equal((await hit(env,'/api/profile',{user:'a',method:'POST',data:{roles:'RPA Automation Developer',daily:true}})).status,200);
  assert.equal((await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture})).status,200);
  const a=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.equal(a.matches[0].id,job.id);
  assert.ok(a.matches[0].score>=70);
  const b=await (await hit(env,'/api/workspace',{user:'b'})).json();
  assert.equal(b.cvUpdated,null);
  assert.equal(b.matches.length,0);
  assert.equal(db.prepare('SELECT cv FROM profiles WHERE owner=?').get('a').cv.includes(fixture),false);
  for(const status of ['saved','applied','interview'])assert.equal((await hit(env,'/api/applications',{user:'a',method:'POST',data:{id:job.id,status}})).status,200);
  assert.equal((await (await hit(env,'/api/workspace',{user:'b'})).json()).saved.length,0);
  const pdf=await (await hit(env,'/api/report.pdf',{user:'a'})).text();
  assert.match(pdf,/^%PDF/);
  assert.match(pdf,/Example QA Employer/);
  assert.match(pdf,/interview/);
  const otherReport=await (await hit(env,'/api/report.pdf',{user:'b'})).text();
  assert.match(otherReport,/No applications recorded for this report/);
  assert.match(otherReport,/No replies recorded for this report/);
  assert.doesNotMatch(otherReport,/Example QA Employer \/ RPA Automation Developer \/ (?:20|interview)/);
  const message={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'generate_daily_job_reports',arguments:{}}};
  assert.equal((await (await hit(env,'/mcp',{user:'b',method:'POST',data:message})).json()).result.isError,true);
  for (const expected of [1,0]) {
    const result=await (await hit(env,'/mcp',{user:'owner',method:'POST',data:message})).json();
    assert.equal(JSON.parse(result.result.content[0].text).processed,expected);
  }
  assert.equal((await hit(env,'/api/cv',{user:'a',method:'DELETE'})).status,200);
  assert.equal(db.prepare('SELECT cv FROM profiles WHERE owner=?').get('a').cv,null);
});

test('privacy information is public and workspace deletion clears only the signed-in candidate’s data',async t=>{
  const {env,db}=await environment();
  const privacy=await hit(env,'/privacy');
  assert.equal(privacy.status,200);
  assert.match(await privacy.text(),/Limited Use requirements/);
  assert.match(await (await hit(env,'/')).text(),/href="\/privacy"/);
  const deletion=(user,confirmation='DELETE',from=origin)=>hit(env,'/api/workspace',{user,method:'DELETE',from,data:{confirmation}});
  assert.equal((await deletion()).status,401);
  assert.equal((await deletion('a','no')).status,400);
  assert.equal((await deletion('a','DELETE','https://unrelated.test')).status,403);

  for(const user of ['a','b']) {
    await hit(env,'/api/profile',{user,method:'POST',data:{roles:job.title,daily:true}});
    await hit(env,'/api/cv',{user,method:'POST',contentType:'text/plain',data:fixture});
    await hit(env,'/api/applications',{user,method:'POST',data:{id:job.id,status:'applied'}});
  }
  const date=new Date().toISOString(), pakistanDay=(await (await hit(env,'/api/workspace',{user:'a'})).json()).day;
  db.prepare("INSERT INTO automation_runs(id,owner,day,trigger,status,started_at) VALUES('in-progress','a',?,'manual','running',?)").run(pakistanDay,date);
  assert.equal((await deletion('a')).status,409);
  assert.ok(db.prepare("SELECT cv FROM profiles WHERE owner='a'").get().cv);
  db.prepare("UPDATE automation_runs SET status='complete' WHERE id='in-progress'").run();
  db.prepare('INSERT INTO daily_reports(owner,day,payload,created_at) VALUES(?,?,?,?)').run('a',pakistanDay,'{}',date);
  db.prepare('INSERT INTO recruiter_messages VALUES(?,?,?,?,?,?,?,?,?)')
    .run('a','reply','thread','recruiter@example.test','Interview invitation','interview',date,null,job.id);
  db.prepare('INSERT INTO gmail_connections(owner,refresh_token,connected_at) VALUES(?,?,?)')
    .run('a',await encryptCv('qa-refresh','gmail:a',env.JH_CV_KEY),date);
  db.prepare('INSERT INTO private_jobs VALUES(?,?,?,?)').run('a','private-fixture',JSON.stringify(job),Date.now()+60000);
  let revoked=false;
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(target,options)=>{
    assert.equal(target,'https://oauth2.googleapis.com/revoke');
    assert.equal(options.body.get('token'),'qa-refresh');
    revoked=true;return new Response(null,{status:200});
  };
  assert.deepEqual(await (await deletion('a')).json(),{ok:true,gmailRevoked:true});
  assert.ok(revoked);
  const workspace=await (await hit(env,'/api/workspace',{user:'a'})).json();
  for(const key of ['saved','reports','inbox','runs','matches'])assert.deepEqual(workspace[key],[]);
  assert.equal(workspace.daily,false);
  assert.equal(workspace.cvUpdated,null);
  assert.equal(workspace.gmailConnected,false);
  for(const table of ['profiles','private_jobs','oauth_requests','gmail_connections','recruiter_messages','applications','daily_reports','automation_runs'])
    assert.equal(db.prepare("SELECT count(*) AS count FROM "+table+" WHERE owner='a'").get().count,0);
  assert.equal((await (await hit(env,'/api/workspace',{user:'b'})).json()).saved.length,1);
});

test('workspace deletion cancels a Gmail authorization already in progress',async t=>{
  const {env,db}=await environment();
  Object.assign(env,{JH_GMAIL_CLIENT_ID:'fixture-client',JH_GMAIL_CLIENT_SECRET:'fixture-secret',JH_PUBLIC_ORIGIN:origin});
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let release,started;
  const exchange=new Promise(resolve=>{release=resolve;});
  const requested=new Promise(resolve=>{started=resolve;});
  const calls=[];
  globalThis.fetch=async(target,options)=>{
    calls.push(target);
    if(target.endsWith('/token')) {
      started();
      return exchange;
    }
    assert.equal(target,'https://oauth2.googleapis.com/revoke');
    assert.equal(options.body.get('token'),'late-refresh');
    return new Response(null,{status:200});
  };
  const {authorizationUrl}=await (await hit(env,'/api/gmail/connect',{user:'a',method:'POST',data:{}})).json();
  const state=new URL(authorizationUrl).searchParams.get('state');
  const callback=hit(env,'/oauth/gmail?code=fixture&state='+state,{user:'a'});
  await requested;
  try {
    assert.equal((await hit(env,'/api/workspace',{user:'a',method:'DELETE',data:{confirmation:'DELETE'}})).status,200);
  } finally {
    release(Response.json({refresh_token:'late-refresh',scope:'https://www.googleapis.com/auth/gmail.readonly'}));
  }
  assert.equal((await callback).status,400);
  assert.equal(db.prepare("SELECT count(*) AS count FROM gmail_connections WHERE owner='a'").get().count,0);
  assert.deepEqual(calls,['https://oauth2.googleapis.com/token','https://oauth2.googleapis.com/revoke']);
});

test('text from DOCX and PDF is readable in the Worker',async()=>{
  const doc=zipSync({'word/document.xml':enc.encode('<w:document><w:p><w:r><w:t>'+fixture+'</w:t></w:r></w:p></w:document>')});
  assert.match(await cvText(doc.buffer,'sample.docx'),/Orchestrator/);
  const pdf=reportPdf({day:'2026-11-28',matches:2,applied:[],replies:[],pending:[]});
  assert.match(await cvText(pdf.buffer,'sample.pdf'),/JobHunter AI/);
});

test('openings search fetches an employer feed, filters stale listings and pages live results',async t=>{
  const {env,db}=await environment();
  db.prepare("DELETE FROM feed_cache WHERE feed='greenhouse:canonical'").run();
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let feedCalls=0;
  const base={title:'QA Automation Developer',location:{name:'Lahore'},content:'UiPath and SQL.',updated_at:new Date().toISOString()};
  globalThis.fetch=async target=>{
    const url=new URL(target);
    assert.equal(url.origin,'https://boards-api.greenhouse.io');
    assert.match(url.pathname,/\/canonical\/jobs$/);
    const jobs=Array.from({length:30+ ++feedCalls},(_,i)=>({...base,title:base.title+' '+(i+1),id:i+1,absolute_url:'https://job-boards.greenhouse.io/canonical/jobs/'+(i+1)}));
    const inactive=[{validThrough:'2020-01-01'},{content:'Pay an application fee to get started.'}];
    for(const [i,item] of inactive.entries()) jobs.push({...base,...item,title:base.title+' archived '+i,id:100+i,absolute_url:'https://job-boards.greenhouse.io/canonical/jobs/'+(100+i)});
    return Response.json({jobs});
  };
  const search=async offset=>await (await hit(env,'/api/jobs?q=Automation&place=Lahore&offset='+offset)).json();
  const first=await search(0), second=await search(first.nextOffset);
  assert.equal(first.total,31);
  assert.equal(first.liveCount,31);
  assert.equal(first.jobs.length,30);
  assert.equal(second.jobs.length,1);
  assert.equal(second.nextOffset,null);
  assert.equal(new Set([...first.jobs,...second.jobs].map(job=>job.id)).size,31);
  assert.ok(first.jobs.every(job=>job.verified===true));
  assert.equal(feedCalls,1);
  db.prepare("UPDATE feed_cache SET fetched_at=? WHERE feed='greenhouse:canonical'").run(Date.now()-2*60000);
  const refreshPath='/api/jobs?q=Automation&place=Lahore&refresh=1';
  assert.equal((await (await hit(env,refreshPath)).json()).total,31);
  assert.equal((await (await hit(env,refreshPath,{user:'a'})).json()).total,32);
  assert.equal((await (await hit(env,refreshPath,{user:'a'})).json()).total,32);
  assert.equal(feedCalls,2);
  const image=await hit(env,'/career-workspace.jpg');
  assert.equal(image.headers.get('Content-Type'),'image/jpeg');
  const bytes=new Uint8Array(await image.arrayBuffer());
  assert.deepEqual([...bytes.slice(0,3)],[255,216,255]);
});

test('published base pay from Ashby and Lever drives salary matching',async t=>{
  const {env,db}=await environment();
  db.prepare("DELETE FROM feed_cache WHERE feed IN ('ashby:ashby','lever:palantir')").run();
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async target=>{
    const url=new URL(target);
    const listing={title:job.title,descriptionPlain:job.description,publishedAt:job.publish,location:'Lahore',workplaceType:'remote'};
    if(url.hostname==='api.lever.co')return Response.json([{...listing,id:'low-pay',hostedUrl:'https://jobs.lever.co/palantir/low-pay',
      salaryRange:{currency:'USD',interval:'per-year',min:60000,max:70000}}]);
    assert.equal(url.hostname,'api.ashbyhq.com');
    assert.equal(url.searchParams.get('includeCompensation'),'true');
    return Response.json({jobs:[{...listing,isListed:true,jobUrl:'https://jobs.ashbyhq.com/ashby/comparable-pay',compensation:{summaryComponents:[
      {compensationType:'Salary',currencyCode:'USD',interval:'1 YEAR',minValue:95000,maxValue:110000},
      {compensationType:'Bonus',currencyCode:'USD',interval:'1 YEAR',minValue:12000,maxValue:14000}
    ]}}]});
  };
  const browse=await (await hit(env,'/api/jobs')).json();
  assert.equal(browse.jobs.find(item=>item.source==='lever').data.salary.max,70000);
  await hit(env,'/api/profile',{user:'a',method:'POST',data:{roles:job.title,salary:90000,period:'year',currency:'USD'}});
  await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture});
  const result=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.ok(result.matches.some(item=>item.source==='ashby'&&!item.unknown.length));
  assert.ok(!result.matches.some(item=>item.source==='lever'));
});

test('platform links and imported alerts retain canonical vacancy URLs without following links',async()=>{
  const date=new Date().toISOString();
  const links=platformLinks('RPA developer','Lahore');
  assert.equal(links.length,6);
  assert.equal(links.find(link=>link.id==='rozee').url,'https://www.rozee.pk/job/jsearch/q/RPA%20developer/');
  const examples=[
    ['jobs@linkedin.com','https://www.linkedin.com/jobs/view/123?utm_source=alert','LinkedIn'],
    ['jobs@indeed.com','https://www.indeed.com/viewjob?jk=123','Indeed'],
    ['jobs@rozee.pk','https://rozee.pk/job/developer-123','Rozee.pk'],
    ['jobs@mustakbil.com','https://www.mustakbil.com/jobs/job/123','Mustakbil'],
    ['jobs@glassdoor.com','https://www.glassdoor.com/job-listing/developer-123','Glassdoor'],
    ['googlealerts-noreply@google.com','https://www.google.com/url?url=https%3A%2F%2Fwww.linkedin.com%2Fjobs%2Fview%2F42','LinkedIn']
  ];
  for(const [sender,link,source] of examples) {
    const output=await alertJobs({sender,received:date,html:`<a href="${link}">RPA Developer at Example Co</a><a href="https://example.net/jobs/view/5">Unexpected host</a>`});
    assert.equal(output.length,1);
    assert.equal(output[0].source,source);
    assert.equal(output[0].verified,false);
    assert.equal(output[0].viaGoogleAlert,sender.endsWith('@google.com'));
    assert.ok(!output[0].url.includes('utm_source'));
  }
});

test('the public directory lists all requested platforms and reflects enabled application routes',async()=>{
  const path='/api/sources?q=RPA%20developer&place=Lahore';
  const {platforms}=await (await hit({},path)).json();
  const byId=Object.fromEntries(platforms.map(item=>[item.id,item]));
  assert.deepEqual(Object.keys(byId).sort(),['career-sites','glassdoor','google','indeed','linkedin','mustakbil','rozee']);
  assert.equal(byId.linkedin.url,'https://www.linkedin.com/');
  assert.equal(byId.glassdoor.url,'https://www.glassdoor.com/');
  assert.equal(byId.linkedin.application,'partner');
  assert.equal(byId.mustakbil.application,'manual');
  assert.equal(byId.google.application,'employer');
  assert.equal(byId['career-sites'].application,'employer-key');
  const indeedLink=new URL(byId.indeed.url);
  assert.equal(indeedLink.searchParams.get('q'),'RPA developer');
  assert.equal(indeedLink.searchParams.get('l'),'Lahore');
  const configured={JH_PUBLIC_ORIGIN:origin,JH_INDEED_PUBLISHER_ORIGIN:'https://indeed.example.test',
    JH_INDEED_PUBLISHER_APP:'test-app',JH_INDEED_PUBLISHER_PLACEMENT:'test-placement',
    JH_GREENHOUSE_AUTH:JSON.stringify({example:{key:'test-only',permission:'employer-authorized'}})};
  const updated=(await (await hit(configured,path)).json()).platforms;
  assert.equal(updated.find(item=>item.id==='indeed').discovery,'indeed');
  assert.equal(updated.find(item=>item.id==='career-sites').application,'authorized-forms');
});

test('provider job alert variants resolve to individual listings and merge LinkedIn share links',async()=>{
  const received=new Date().toISOString();
  const links = async (sender,urls)=>alertJobs({sender,received,html:urls.map(url=>'<a href="'+url+'">RPA Developer at QA Company</a>').join('')});
  const linkedin=await links('jobs@linkedin.com',[
    'https://uk.linkedin.com/comm/jobs/view/123?trk=alert',
    'https://www.linkedin.com/jobs/view/rpa-developer-at-company-123',
    'https://www.linkedin.com/jobs/view/settings'
  ]);
  assert.deepEqual(linkedin.map(job=>job.url),['https://www.linkedin.com/jobs/view/123']);
  const indeed=await links('jobs@indeed.com',[
    'https://www.indeed.com/rc/clk?jk=8q2w3e4r5t6y7u8i&amp;from=alert',
    'https://www.indeed.com/rc/clk?q=developer',
    'https://example.org/rc/clk?jk=8q2w3e4r5t6y7u8i'
  ]);
  assert.deepEqual(indeed.map(job=>job.url),['https://www.indeed.com/viewjob?jk=8q2w3e4r5t6y7u8i']);
  const glassdoor=await links('jobs@glassdoor.com',[
    'https://www.glassdoor.com/Job/index.htm?jl=1001234567890&amp;utm_source=alert',
    'https://www.glassdoor.com/Job/index.htm?q=RPA'
  ]);
  assert.deepEqual(glassdoor.map(job=>job.url),['https://www.glassdoor.com/Job/index.htm?jl=1001234567890']);
  const rozee='https://www.rozee.pk/qa-employer-rpa-developer-jobs-1932816';
  const directGoogle='https://www.google.com/search?q=rpa+jobs#fpstate=tldetail&htidocid=QA42%3D%3D';
  const workable='https://apply.workable.com/qa-employer/j/A6F327CB57/';
  const icims='https://careers-qa-employer.icims.com/jobs/23136/rpa-developer/job';
  const google=await links('googlealerts-noreply@google.com',[rozee,directGoogle,workable,icims,
    'https://www.google.com/search?q=rpa+jobs#fpstate=tldetail',
    'https://apply.workable.com/qa-employer/',
    'https://careers-qa-employer.icims.com/jobs/search']);
  assert.deepEqual(google.map(job=>job.url),[rozee,directGoogle,workable,icims]);
  assert.deepEqual(google.map(job=>job.source),['Rozee.pk','Google Jobs','Company career site','Company career site']);
  assert.ok(google.every(job=>job.viaGoogleAlert&&!job.verified));
});

test('source filters display private Google alert leads for other companies and keep the original employer posting',async()=>{
  const {env,db}=await environment();
  const external='https://careers.novacare.example/job/lahore/rpa-automation-developer-410';
  const wrapper=value=>'https://www.google.com/url?url='+encodeURIComponent(value);
  const links=[external,job.url,'https://novacare.example/careers','https://127.0.0.1/jobs/developer-410',
    'https://rozee.pk/job/jsearch?q=RPA','https://www.google.com/search?q=rpa+jobs','https://short.example/link'];
  const html=links.map(url=>`<a href="${wrapper(url)}">RPA Automation Developer at QA Company</a>`).join('');
  const leads=await alertJobs({sender:'Google Alerts <googlealerts-noreply@google.com>',received:new Date().toISOString(),html});
  assert.deepEqual(leads.map(item=>item.url),[external,job.url]);
  for(const item of leads){
    assert.equal(item.viaGoogleAlert,true);
    assert.equal(item.publish,null);
    db.prepare('INSERT INTO private_jobs VALUES(?,?,?,?)').run('a',item.id,JSON.stringify(item),Date.now()+60000);
  }
  const browse=async (source,user)=>await (await hit(env,'/api/jobs?source='+source,{user})).json();
  const google=await browse('google','a');
  assert.equal(google.total,2);
  assert.ok(google.jobs.some(item=>item.url===job.url&&item.id===job.id&&item.verified&&item.sources.includes('employers')));
  assert.ok(google.jobs.some(item=>item.url===external&&!item.verified&&item.sources.includes('career-sites')));
  assert.equal((await browse('career-sites','a')).total,2);
  assert.equal((await browse('google','b')).total,0);
  assert.equal((await browse('google')).total,0);
});

test('Google Alerts feeds import private vacancy leads without Gmail and check again on the daily schedule',async t=>{
  const {env,db}=await environment();
  const source='/api/google-alert-feed';
  const feed='https://www.google.com/alerts/feeds/1234567890/0987654321';
  const candidate='https://careers.example.org/jobs/developer-410';
  const linkedin='https://www.linkedin.com/jobs/view/794';
  const time=new Date().toISOString();
  const entry=(url,title,date=time)=>'<entry><title type="html">'+title+'</title><link href="https://www.google.com/url?rct=j&amp;url='+
    encodeURIComponent(url)+'"/><published>'+date+'</published><content type="html">UiPath &lt;b&gt;automation&lt;/b&gt; in Lahore</content></entry>';
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let calls=0;
  let entries=[entry(candidate,'RPA &lt;b&gt;Developer&lt;/b&gt; at QA Employer'),entry(candidate,'RPA Developer at QA Employer'),
    entry('https://www.google.com/search?q=generic','Generic search'),entry('https://127.0.0.1/jobs/developer-410','Unsafe local listing'),
    entry('https://jobs.example.org/jobs/developer-420','Expired test vacancy','2020-01-01T04:00:00Z')];
  globalThis.fetch=async(target,options)=>{
    assert.equal(target,feed);
    assert.equal(options.redirect,'manual');
    calls++;
    return new Response('<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">'+entries.join('')+'</feed>');
  };
  const connect=(url,user='a',from=origin)=>hit(env,source,{user,from,method:'POST',data:{url}});
  assert.equal((await connect(feed,'')).status,401);
  assert.equal((await connect(feed,'a','https://other.example')).status,403);
  for(const url of ['http://www.google.com/alerts/feeds/1234567890/0987654321','https://other.example/alerts/feeds/1234567890/0987654321',feed+'?next=external'])
    assert.equal((await connect(url)).status,400);
  assert.equal(calls,0);
  await hit(env,'/api/profile',{user:'a',method:'POST',data:{roles:'RPA Developer',daily:true}});
  await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture});
  assert.deepEqual(await (await connect(feed)).json(),{connected:true,count:1,unavailable:false});
  assert.doesNotMatch(db.prepare("SELECT url_cipher FROM google_alert_feeds WHERE owner='a'").get().url_cipher,/1234567890/);
  const browse=async(user,platform='google')=>await (await hit(env,'/api/jobs?source='+platform,{user})).json();
  assert.deepEqual((await browse('a')).jobs.map(j=>j.url),[candidate]);
  assert.equal((await browse('a')).jobs[0].verified,false);
  assert.equal((await browse('b')).total,0);
  assert.equal((await browse()).total,0);
  const before=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.deepEqual(Object.keys(before.googleFeed).sort(),['last_checked','state']);
  assert.equal(before.gmailConnected,false);
  await hit(env,source+'/refresh',{user:'a',method:'POST',data:{}});
  assert.equal(calls,1);

  entries=[entry(linkedin,'RPA Developer at Other Company')];
  db.prepare("UPDATE google_alert_feeds SET last_checked=0 WHERE owner='a'").run();
  const run=await hit(env,'/api/internal/automation',{method:'POST',extra:{Authorization:'Bearer '+env.JH_CRON_TOKEN}});
  assert.equal((await run.json()).processed,1);
  assert.equal(calls,2);
  assert.equal((await browse('a','linkedin')).jobs[0].url,linkedin);
  assert.equal((await browse('a')).total,2);

  assert.equal((await hit(env,source,{user:'a',method:'DELETE'})).status,200);
  assert.equal((await browse('a')).total,0);
  assert.equal((await (await hit(env,'/api/workspace',{user:'a'})).json()).googleFeed,null);
});

test('licensed on-demand search refreshes the selected platform with a private daily limit',async t=>{
  const {env}=await environment();
  Object.assign(env,{JH_INDEX_SEARCH_KEY:'fixture-token',JH_INDEX_SEARCH_TERMS:'licensed-storage-and-display'});
  const original=globalThis.fetch, calls=[];
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async target=>{
    const url=new URL(target);
    assert.equal(url.origin,'https://api.search.brave.com');
    calls.push(url.searchParams.get('q'));
    return Response.json({web:{results:[{url:'https://www.linkedin.com/jobs/view/123',title:'RPA Developer',description:'UiPath opportunity.'},
      {url:'https://www.indeed.com/viewjob?jk=321',title:'RPA Developer',description:'A result from a different site.'}]}});
  };
  const refresh=(user,source='linkedin',from=origin)=>hit(env,'/api/jobs/refresh-sources',{user,method:'POST',from,data:{q:'RPA Developer',place:'Lahore',source}});
  assert.equal((await refresh()).status,401);
  assert.equal((await refresh('a','linkedin','https://foreign.test')).status,403);
  assert.equal((await refresh('a','google')).status,400);
  assert.deepEqual(await (await refresh('a')).json(),{count:1,unavailable:[],limited:false});
  assert.deepEqual(calls,['RPA Developer Lahore jobs site:linkedin.com']);
  const found=async user=>await (await hit(env,'/api/jobs?q=RPA+Developer&place=Lahore&source=linkedin',{user})).json();
  const result=await found('a');
  assert.equal(result.total,1);
  assert.equal(result.jobs[0].location,'');
  assert.equal(result.jobs[0].verified,false);
  assert.equal((await found('b')).total,0);
  assert.equal((await (await refresh('a')).json()).limited,true);
  assert.equal(calls.length,1);
});

test('hosted application automation requires consent, skips unsupported forms and prevents duplicate or uncertain sends',async t=>{
  const {env,db}=await environment();
  env.JH_GREENHOUSE_AUTH=JSON.stringify({canonical:{permission:'employer-authorized',key:'fixture-api-key'}});
  const items=[101,102,103].map(id=>({...job,id:'greenhouse:canonical:'+id,company:'QA Employer '+id,verified:true,url:'https://job-boards.greenhouse.io/canonical/jobs/'+id}));
  db.prepare("UPDATE feed_cache SET payload=? WHERE feed='greenhouse:canonical'").run(JSON.stringify(items));
  const requests=[];
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async (target,opts={})=>{
    const url=new URL(target), id=url.pathname.split('/').at(-1);
    assert.equal(url.hostname,'boards-api.greenhouse.io');
    const known=[['first_name','input_text'],['last_name','input_text'],['email','input_text'],['resume','input_file']];
    if(opts.method!=='POST') {
      const questions=known.map(([name,type])=>({required:true,fields:[{name,type}]}));
      if(id==='102')questions.push({required:true,fields:[{name:'work_authorization',type:'multi_value_single_select'}]});
      return Response.json({questions});
    }
    requests.push(id);
    assert.equal(opts.headers.Authorization,'Basic '+btoa('fixture-api-key:'));
    assert.equal(opts.body.get('first_name'),'Candidate');
    assert.equal(opts.body.get('email'),'a@example.test');
    assert.equal(await opts.body.get('resume').text(),fixture);
    if(id==='103')throw new Error('Controlled timeout after sending');
    return Response.json({success:true,receipt:'QA-RECEIPT-101'});
  };
  const save=autoApply=>hit(env,'/api/profile',{user:'a',method:'POST',data:{first:'Candidate',last:'QA',roles:'RPA Automation Developer',daily:true,autoApply}});
  assert.equal((await save(false)).status,200);
  assert.equal((await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture,extra:{'X-Keep-CV-Attachment':'yes'}})).status,200);
  const run=async()=>await (await hit(env,'/api/automation/run',{user:'a',method:'POST',data:{}})).json();
  assert.equal((await run()).sent,0);
  assert.deepEqual(requests,[]);
  assert.equal((await save(true)).status,200);
  const result=await run();
  assert.equal(result.status,'complete');
  assert.equal(result.sent,1);
  assert.equal(result.needsReview,2);
  assert.deepEqual(requests,['101','103']);
  assert.equal((await run()).sent,0);
  assert.deepEqual(requests,['101','103']);
  assert.equal((await hit(env,'/api/internal/automation',{method:'POST'})).status,401);
  const schedule=()=>hit(env,'/api/internal/automation',{method:'POST',extra:{Authorization:'Bearer '+env.JH_CRON_TOKEN}});
  const control=enabled=>hit(env,'/api/automation/control',{user:'a',method:'POST',data:{enabled}});
  assert.equal((await control(false)).status,200);
  assert.equal((await (await schedule()).json()).processed,0);
  assert.equal((await control(true)).status,200);
  assert.equal((await (await schedule()).json()).processed,1);
  assert.equal((await (await schedule()).json()).processed,0);
  const pdf=await (await hit(env,'/api/report.pdf',{user:'a'})).text();
  assert.match(pdf,/QA-RECEIPT-101/);
  assert.match(pdf,/VACANCIES TO REVIEW/);
  assert.match(pdf,/QA Employer 102 \/ RPA Automation Developer \/ greenhouse/i);
  assert.match(pdf,/Verify delivery before applying again/);
  assert.doesNotMatch(pdf,/QA Employer 102 \/ RPA Automation Developer \/ 20/);
  const workspace=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.deepEqual(workspace.reviews.map(item=>[item.company,item.delivery]).sort(),[['QA Employer 102',null],['QA Employer 103','verify']]);
  assert.equal((await (await hit(env,'/api/workspace',{user:'b'})).json()).reviews.length,0);
});

test('one CV upload starts background discovery and daily matching until the candidate confirms employment',async t=>{
  const {env}=await environment(), requests=[];
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  Object.assign(env,{JH_INDEX_SEARCH_KEY:'fixture-index-token',JH_INDEX_SEARCH_TERMS:'licensed-storage-and-display'});
  const domains={
    'linkedin.com':'https://www.linkedin.com/jobs/view/42?utm_source=fixture',
    'indeed.com':'https://www.indeed.com/viewjob?jk=84',
    'rozee.pk':'https://www.rozee.pk/job/rpa-developer-jobs-126',
    'mustakbil.com':'https://www.mustakbil.com/jobs/job/168',
    'glassdoor.com':'https://www.glassdoor.com/job-listing/rpa-developer-210?jl=210',
    company:'https://novacare.example.com/careers/rpa-automation-developer-410'
  };
  globalThis.fetch=async (target,opts={})=>{
    const url=new URL(target),query=url.searchParams.get('q');
    assert.equal(url.origin,'https://api.search.brave.com');
    assert.equal(opts.headers['X-Subscription-Token'],'fixture-index-token');
    assert.match(query,/^RPA Automation Developer jobs (?:site:|careers apply)/);
    assert.doesNotMatch(query,/anna|@|example\.test/i);
    const domain=query.split('site:')[1]||'company';
    requests.push(domain);
    const result={url:domains[domain],title:'RPA Automation Developer',description:'Job opening for UiPath, SQL and Python. Bachelor degree.'};
    return Response.json({web:{results:[result,{...result,url:'https://unrelated.test/jobs/view/42'},
      {...result,url:result.url.replace(/\d+/, '999'),description:'This job is no longer available.'}]}});
  };
  const pending=[],ctx={waitUntil:promise=>pending.push(promise)};
  const upload=()=>hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:'Anna Example anna@example.test '+fixture,
    extra:{'X-Start-Daily':'yes'},ctx});
  const workspace=async user=>await (await hit(env,'/api/workspace',{user})).json();
  const control=data=>hit(env,'/api/automation/control',{user:'a',method:'POST',data});
  const schedule=async()=>await (await hit(env,'/api/internal/automation',{method:'POST',extra:{Authorization:'Bearer '+env.JH_CRON_TOKEN}})).json();
  assert.equal((await (await upload()).json()).running,true);
  await Promise.all(pending);
  const a=await workspace('a');
  assert.equal(a.daily,true);
  assert.equal(a.searchRoles[0],'RPA Automation Developer');
  assert.deepEqual(requests.sort(),Object.keys(domains).sort());
  const indexed=a.matches.filter(item=>item.discovery==='licensed web index');
  assert.equal(indexed.length,6);
  assert.ok(indexed.some(item=>item.source==='Company career site'&&item.sources.includes('career-sites')));
  assert.ok(indexed.every(item=>!item.verified&&!item.url.includes('utm_')&&!item.url.includes('999')));
  assert.equal((await workspace('b')).matches.length,0);
  assert.equal(a.runs[0].trigger,'upload');
  assert.equal(a.runs[0].summary.sent,0);
  assert.equal(a.reports.length,1);
  assert.equal((await control({hired:true})).status,200);
  assert.equal((await (await upload()).json()).running,false);
  assert.equal((await workspace('a')).hired,true);
  assert.equal((await schedule()).processed,0);
  assert.equal((await control({enabled:true})).status,200);
  assert.equal((await schedule()).processed,1);
  assert.equal(requests.length,6);
});

test('Ashby automation checks current forms and records confirmed or uncertain delivery without duplicates',async t=>{
  const {env,db}=await environment();
  env.JH_ASHBY_AUTH=JSON.stringify({ashby:{permission:'employer-authorized',key:'fixture-ashby-key'}});
  const ids=[1,2,3,4].map(i=>`9e0e1a61-17bc-47e5-b117-ff2fd564f00${i}`);
  const receipt='7a3d9986-a88a-49f4-b363-8da21b893e30';
  const url=id=>'https://jobs.ashbyhq.com/ashby/'+id;
  const items=ids.map((id,i)=>({...job,id:'ashby:ashby:'+url(id),source:'ashby',url:url(id),company:'Ashby QA Employer '+i}));
  db.prepare("UPDATE feed_cache SET payload=? WHERE feed='ashby:ashby'").run(JSON.stringify(items));
  const sent=[], read=[];
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async(target,options={})=>{
    const endpoint=new URL(target);
    assert.equal(endpoint.origin,'https://api.ashbyhq.com');
    assert.equal(options.headers.Authorization,'Basic '+btoa('fixture-ashby-key:'));
    assert.equal(options.method,'POST');
    if(endpoint.pathname==='/jobPosting.info') {
      const {jobPostingId:id,includeUnpublishedJobPostings}=JSON.parse(options.body);
      read.push(id);
      assert.equal(includeUnpublishedJobPostings,false);
      const fields=[['_systemfield_name','String'],['_systemfield_email','Email'],['_systemfield_resume','File']];
      if(id===ids[1])fields.push(['citizenship','ValueSelect']);
      return Response.json({success:true,results:{id,status:'Published',isListed:true,externalLink:url(id),
        surveyFormDefinitions:id===ids[2]?[{isArchived:false,surveyType:'CandidateDataConsent'}]:[],
        applicationFormDefinition:{sections:[{fields:fields.map(([path,type])=>({field:{path,type},isRequired:true}))}]}}});
    }
    assert.equal(endpoint.pathname,'/applicationForm.submit');
    const id=options.body.get('jobPostingId');
    sent.push(id);
    assert.deepEqual(JSON.parse(options.body.get('applicationForm')).fieldSubmissions,[
      {path:'_systemfield_name',value:'Candidate QA'},{path:'_systemfield_email',value:'a@example.test'},{path:'_systemfield_resume',value:'resume_1'}]);
    assert.equal(await options.body.get('resume_1').text(),fixture);
    if(id===ids[3])throw new Error('Controlled timeout after send');
    return Response.json({success:true,results:{submittedFormInstance:{id:receipt},formMessages:{blocked:false}}});
  };
  const save=autoApply=>hit(env,'/api/profile',{user:'a',method:'POST',data:{first:'Candidate',last:'QA',roles:'RPA Automation Developer',daily:true,autoApply}});
  const upload=keep=>hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture,extra:keep?{'X-Keep-CV-Attachment':'yes'}:{}});
  const run=async()=>await (await hit(env,'/api/automation/run',{user:'a',method:'POST',data:{}})).json();
  assert.equal((await save(false)).status,200);
  assert.equal((await upload(true)).status,200);
  assert.equal((await run()).sent,0);
  assert.equal(read.length,0);
  assert.equal((await save(true)).status,200);
  assert.equal((await upload(false)).status,200);
  assert.equal((await run()).sent,0);
  assert.equal(read.length,0);
  assert.equal((await upload(true)).status,200);
  const result=await run();
  assert.equal(result.sent,1);
  assert.equal(result.needsReview,3);
  assert.deepEqual(sent,[ids[0],ids[3]]);
  assert.equal((await run()).sent,0);
  assert.deepEqual(sent,[ids[0],ids[3]]);
  const candidate=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.equal(candidate.saved[0].receipt,receipt);
  assert.equal(candidate.reviews.find(item=>item.company==='Ashby QA Employer 3').delivery,'verify');
  assert.match(await (await hit(env,'/api/report.pdf',{user:'a'})).text(),new RegExp(receipt));
});

test('the Indeed publisher page exposes the approved widget on an isolated host only',async()=>{
  const {env}=await environment();
  const publisher='https://jobs-widget.example.test';
  Object.assign(env,{JH_PUBLIC_ORIGIN:origin,JH_INDEED_PUBLISHER_ORIGIN:publisher,
    JH_INDEED_PUBLISHER_APP:'fixture-app',JH_INDEED_PUBLISHER_PLACEMENT:'fixture-placement'});
  let session=await (await hit(env,'/api/session')).json();
  assert.equal(session.indeedOrigin,publisher);
  const dashboard=await hit(env,'/');
  const mainPolicy=dashboard.headers.get('Content-Security-Policy');
  assert.ok(mainPolicy.includes('frame-src '+publisher));
  assert.ok(!mainPolicy.includes('plugins.indeed.com'));
  assert.match(await dashboard.text(),/sandbox="allow-scripts allow-same-origin allow-popups/);
  const browse=await worker.fetch(new Request(publisher+'/?q=RPA%20Developer&l=Lahore'),env);
  assert.equal(browse.status,200);
  assert.ok(browse.headers.get('Content-Security-Policy').includes('frame-ancestors '+origin));
  const widget=await browse.text();
  assert.match(widget,/plugins\.indeed\.com\/publisher-plugin\/main\.js/);
  assert.match(widget,/data-indeed-search-what="RPA Developer"/);
  assert.match(widget,/data-indeed-search-where="Lahore"/);
  assert.match(widget,/data-indeed-placement-id="fixture-placement"/);
  const attackerHeaders={'oai-authenticated-user-id':'a','oai-authenticated-user-email':'a@example.test'};
  assert.equal((await worker.fetch(new Request(publisher+'/api/workspace',{headers:attackerHeaders}),env)).status,404);
  assert.equal((await worker.fetch(new Request(publisher+'/api/cv',{method:'POST',headers:attackerHeaders}),env)).status,405);
  env.JH_INDEED_PUBLISHER_ORIGIN=origin;
  session=await (await hit(env,'/api/session')).json();
  assert.equal(session.indeedOrigin,null);
});

test('an email route requires an explicit CV request, one recipient and an approved employer address',()=>{
  const accepted=emailInstruction('<p>Send your résumé to <a href="mailto:hr@employer.test">Hiring</a>.</p><p>Subject: “RPA 511”</p>');
  assert.deepEqual(accepted,{recipient:'hr@employer.test',subject:'RPA 511',extension:null});
  assert.equal(emailInstruction('Email hr@employer.test with your CV in PDF format.').extension,'pdf');
  assert.equal(emailInstruction('For questions about your CV, contact hr@employer.test.'),null);
  assert.equal(emailInstruction('Send your CV to hr@employer.test or copy other@employer.test.'),null);
  assert.equal(emailInstruction('Don’t send your CV to hr@employer.test.'),null);
  assert.equal(emailInstruction('Send your CV to hr@employer.test. Include your national ID.'),null);
  assert.equal(emailInstruction('Send your CV to hr@employer.test. Use the specified subject line.'),null);
  const routes=emailApplicationRoutes({JH_EMAIL_APPLICATION_ROUTES:JSON.stringify({'lever:palantir':['employer.test','gmail.com','approved-mailbox@gmail.com']})});
  const job={id:'lever:palantir:1',title:'RPA Developer'};
  assert.equal(emailDestination({...job,description:'Send your CV to hr@employer.test.'},routes).recipient,'hr@employer.test');
  assert.equal(emailDestination({...job,description:'Send your CV to hr@employer.test.bad.test.'},routes),null);
  assert.equal(emailDestination({...job,description:'Send your CV to hr@gmail.com.'},routes),null);
  assert.equal(emailDestination({...job,description:'Send your CV to approved-mailbox@gmail.com.'},routes).recipient,'approved-mailbox@gmail.com');
});

test('daily email applications require Gmail send consent, share the form cap, and report replies without resend',async t=>{
  const {env,db}=await environment();
  Object.assign(env,{JH_GMAIL_CLIENT_ID:'fixture-client',JH_GMAIL_CLIENT_SECRET:'fixture-secret',JH_PUBLIC_ORIGIN:origin,
    JH_EMAIL_APPLICATION_ROUTES:JSON.stringify({'lever:palantir':['employer.test']}),JH_GREENHOUSE_AUTH:JSON.stringify({canonical:{permission:'employer-authorized',key:'fixture-form-key'}})});
  const emailJobs=[['accept','hr@employer.test'],['timeout','talent@employer.test'],['capped','careers@employer.test'],
    ['foreign','hr@different.test'],['informational','info@employer.test']].map(([key,address],i)=>({...job,id:'lever:palantir:'+key,source:'lever',company:'Email QA Employer '+i,
    url:'https://jobs.lever.co/palantir/'+key,publish:new Date(Date.now()-i*60000).toISOString(),
    description:job.description+(key==='informational'?` For enquiries email ${address}.`:` Send your CV to ${address}. Subject: "RPA ${key}"`)}));
  const formJob={...job,id:'greenhouse:canonical:411',company:'Form QA Employer',url:'https://job-boards.greenhouse.io/canonical/jobs/411'};
  db.prepare("UPDATE feed_cache SET payload=? WHERE feed='greenhouse:canonical'").run(JSON.stringify([formJob]));
  db.prepare("UPDATE feed_cache SET payload=? WHERE feed='lever:palantir'").run(JSON.stringify(emailJobs));
  const inboxTime=()=>String(Date.now()+2000), sends=[];
  let formSends=0, scanCount=0;
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const readonly='https://www.googleapis.com/auth/gmail.readonly',sendScope='https://www.googleapis.com/auth/gmail.send';
  globalThis.fetch=async(target,options={})=>{
    const url=new URL(target);
    if(url.hostname==='oauth2.googleapis.com') {
      if(url.pathname==='/revoke')return new Response(null,{status:200});
      if(options.body.get('grant_type')==='authorization_code') {
        const wantsSend=options.body.get('code')==='write-code';
        return Response.json({refresh_token:wantsSend?'fixture-refresh-write':'fixture-refresh-read',access_token:wantsSend?'fixture-access-write':'fixture-access-read',
          scope:wantsSend?readonly+' '+sendScope:readonly});
      }
      const write=options.body.get('refresh_token')==='fixture-refresh-write';
      return Response.json({access_token:write?'fixture-access-write':'fixture-access-read',scope:write?readonly+' '+sendScope:readonly});
    }
    if(url.hostname==='boards-api.greenhouse.io') {
      assert.match(url.pathname,/\/411$/);
      if(options.method==='POST'){formSends++;return Response.json({success:true,receipt:'QA-FORM-411'});}
      return Response.json({questions:[['first_name','input_text'],['last_name','input_text'],['email','input_text'],['resume_text','textarea']]
        .map(([name,type])=>({required:true,fields:[{name,type}]}))});
    }
    assert.equal(url.hostname,'gmail.googleapis.com');
    if(url.pathname.endsWith('/profile'))return Response.json({emailAddress:'candidate@sender.test'});
    if(url.pathname.endsWith('/labels'))return Response.json({labels:[]});
    if(url.pathname.endsWith('/threads/qa-thread')) {
      assert.equal(url.searchParams.get('format'),'full');
      assert.doesNotMatch(url.searchParams.get('fields'),/body/);
      scanCount++;
      const email=(id,labels)=>({id,threadId:'qa-thread',labelIds:labels,internalDate:inboxTime(),snippet:'Interview invitation',
        payload:{headers:[{name:'From',value:'Recruiter <hr@employer.test>'},{name:'Subject',value:'Interview invitation'}]}});
      return Response.json({id:'qa-thread',messages:[email('qa-gmail-message',['SENT']),email('qa-recruiter-reply',['INBOX'])]});
    }
    assert.ok(url.pathname.endsWith('/messages/send'));
    assert.equal(options.headers.Authorization,'Bearer fixture-access-write');
    assert.equal(options.method,'POST');
    const mime=Buffer.from(JSON.parse(options.body).raw,'base64url').toString('utf8');
    assert.match(mime,/^From: candidate@sender\.test\r\n/);
    assert.doesNotMatch(mime,/\r\n(?:Cc|Bcc):/i);
    const recipient=mime.match(/\r\nTo: ([^\r\n]+)/)[1];
    assert.ok(['hr@employer.test','talent@employer.test'].includes(recipient));
    assert.match(mime,/Subject: =\?UTF-8\?B\?/);
    const attachment=mime.match(/filename="resume\.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)\r\n--/)[1];
    assert.equal(Buffer.from(attachment,'base64').toString('utf8'),fixture);
    sends.push(recipient);
    if(recipient==='talent@employer.test')throw new Error('Controlled timeout after requesting send');
    return Response.json({id:'qa-gmail-message',threadId:'qa-thread'});
  };
  const save=(autoEmailApply,autoApply=false)=>hit(env,'/api/profile',{user:'a',method:'POST',data:{first:'Candidate',last:'QA',
    roles:'RPA Automation Developer',daily:true,autoEmailApply,autoApply,dailyCap:3}});
  const upload=keep=>hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture,extra:keep?{'X-Keep-CV-Attachment':'yes'}:{}});
  const run=async()=>await (await hit(env,'/api/automation/run',{user:'a',method:'POST',data:{}})).json();
  const connect=async send=>{
    const link=await (await hit(env,'/api/gmail/connect',{user:'a',method:'POST',data:{send}})).json();
    const url=new URL(link.authorizationUrl);
    assert.equal(url.searchParams.get('scope').includes(sendScope),send);
    const callback='/oauth/gmail?code='+(send?'write-code':'read-code')+'&state='+url.searchParams.get('state');
    assert.equal((await hit(env,callback,{user:'a'})).status,303);
  };
  await save(true);await upload(true);await connect(false);
  assert.equal((await run()).emailed,0);
  await connect(true);await save(false);
  assert.equal((await run()).emailed,0);
  await save(true);await upload(false);
  assert.equal((await run()).emailed,0);
  assert.deepEqual(sends,[]);
  await save(true,true);await upload(true);
  const scheduled=await hit(env,'/api/internal/automation',{method:'POST',extra:{Authorization:'Bearer '+env.JH_CRON_TOKEN}});
  assert.equal((await scheduled.json()).processed,1);
  const afterSchedule=await (await hit(env,'/api/workspace',{user:'a'})).json();
  const result=afterSchedule.runs.find(item=>item.trigger==='scheduled').summary;
  assert.equal(result.emailed,1);
  assert.equal(result.sent,2);
  assert.equal(formSends,1);
  assert.deepEqual(sends,['hr@employer.test','talent@employer.test']);
  const followup=await run();
  assert.equal(followup.emailed,0);
  assert.equal(followup.newReplies,1);
  assert.equal((await run()).newReplies,0);
  assert.ok(scanCount>=1);
  assert.equal(sends.length,2);
  const candidate=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.equal(candidate.gmailSender,'candidate@sender.test');
  assert.equal(candidate.saved.find(item=>item.channel==='email').recipient,'hr@employer.test');
  assert.equal(candidate.saved.find(item=>item.channel==='email').status,'interview');
  assert.equal(candidate.reviews.find(item=>item.company==='Email QA Employer 1').delivery,'verify');
  const pdf=await (await hit(env,'/api/report.pdf',{user:'a'})).text();
  assert.match(pdf,/CV emailed to hr@employer\.test \/ Gmail message qa-gmail-message/);
  assert.match(pdf,/Interview invitation/);
  const action=await hit(env,'/api/gmail/disconnect',{user:'a',method:'POST',data:{}});
  assert.equal(action.status,200);
  assert.equal((await (await hit(env,'/api/workspace',{user:'a'})).json()).gmailSender,null);
});

test('Gmail OAuth and licensed search are owner-scoped and recruiter replies appear in the report',async t=>{
  const {env,db}=await environment();
  Object.assign(env,{JH_GMAIL_CLIENT_ID:'fixture-client',JH_GMAIL_CLIENT_SECRET:'fixture-secret',JH_PUBLIC_ORIGIN:origin,JH_JOOBLE_KEY:'fixture-jooble',JH_JOOBLE_HOST:'jooble.org'});
  const calls=[];
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async (target,opts={})=>{
    const url=new URL(target);calls.push(url.hostname+url.pathname);
    if(url.pathname==='/token') {
      assert.equal(opts.body.get('client_secret'),'fixture-secret');
      if(opts.body.get('grant_type')==='authorization_code') {
        assert.ok(opts.body.get('code_verifier'));
        return Response.json({scope:'https://www.googleapis.com/auth/gmail.readonly',refresh_token:'private-test-refresh'});
      }
      assert.equal(opts.body.get('refresh_token'),'private-test-refresh');
      return Response.json({access_token:'fixture-access'});
    }
    if(url.hostname==='gmail.googleapis.com') {
      assert.equal(opts.headers.Authorization,'Bearer fixture-access');
      if(url.pathname.endsWith('/labels'))return Response.json({labels:[{id:'Label_JobHunter',name:'JobHunter'}]});
      if(url.pathname.endsWith('/messages')) {
        assert.equal(url.searchParams.get('labelIds'),'Label_JobHunter');
        if(url.searchParams.get('pageToken')==='alerts')return Response.json({messages:[{id:'job-alert'}]});
        return Response.json({messages:[{id:'recruiter-reply'}],nextPageToken:'alerts'});
      }
      const alert=url.pathname.endsWith('/job-alert');
      const subject=alert?'Open role':job.title+' interview invitation at '+job.company;
      const sender=alert?'jobs@linkedin.com':'recruiting@example.test';
      return Response.json({internalDate:String(Date.now()),threadId:'thread',snippet:alert?'job alert':'Schedule an interview for '+job.title,
        payload:{headers:[{name:'From',value:sender},{name:'Subject',value:subject}],mimeType:'text/html',
          body:{data:btoa(alert?'<a href="https://www.linkedin.com/jobs/view/42">RPA Automation Developer at Example QA Employer</a>':'<p>Interview invitation</p>')}}});
    }
    if(url.hostname==='jooble.org') {
      assert.equal(JSON.parse(opts.body).keywords,'RPA Automation Developer');
      return Response.json({jobs:[{title:'RPA Automation Developer',company:'Example syndicated employer',location:'Lahore',link:'https://jooble.org/job/123',snippet:'UiPath and SQL.'}]});
    }
    throw new Error('Unexpected fixture request');
  };
  await hit(env,'/api/profile',{user:'a',method:'POST',data:{roles:'RPA Automation Developer'}});
  await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture});
  await hit(env,'/api/applications',{user:'a',method:'POST',data:{id:job.id,status:'applied'}});
  const {authorizationUrl}=await (await hit(env,'/api/gmail/connect',{user:'a',method:'POST',data:{}})).json();
  const authorize=new URL(authorizationUrl);
  assert.equal(authorize.searchParams.get('code_challenge_method'),'S256');
  const callback='/oauth/gmail?code=fixture-code&state='+authorize.searchParams.get('state');
  assert.equal((await hit(env,callback,{user:'b'})).status,400);
  assert.equal((await hit(env,callback,{user:'a'})).status,303);
  assert.equal((await hit(env,callback,{user:'a'})).status,400);
  assert.doesNotMatch(db.prepare('SELECT refresh_token FROM gmail_connections WHERE owner=?').get('a').refresh_token,/private-test-refresh/);
  const run=await (await hit(env,'/api/automation/run',{user:'a',method:'POST',data:{}})).json();
  assert.equal(run.newReplies,1);
  assert.equal(run.alerts,1);
  const repeat=await (await hit(env,'/api/automation/run',{user:'a',method:'POST',data:{}})).json();
  assert.equal(repeat.newReplies,0);
  assert.equal(repeat.alerts,0);
  assert.ok(calls.includes('jooble.org/api/fixture-jooble'));
  const user=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.equal(user.inbox[0].category,'interview');
  assert.equal(user.saved[0].status,'interview');
  assert.equal(user.gmailConnected,true);
  assert.ok(user.matches.some(item=>item.source==='LinkedIn'));
  assert.ok(user.matches.some(item=>item.source==='Jooble'));
  assert.match(await (await hit(env,'/api/report.pdf',{user:'a'})).text(),/recruiting@example.test/);
  assert.equal((await (await hit(env,'/api/workspace',{user:'b'})).json()).inbox.length,0);
});

test('daily applications advance past reviewed jobs, track recruitment updates and stop after the candidate confirms employment', async t=>{
  const {env,db}=await environment();
  const firstDay=new Date('2026-11-10T12:00:00Z');
  t.mock.timers.enable({apis:['Date'],now:firstDay});
  Object.assign(env,{JH_GMAIL_CLIENT_ID:'fixture-client',JH_GMAIL_CLIENT_SECRET:'fixture-secret',JH_PUBLIC_ORIGIN:origin,
    JH_GREENHOUSE_AUTH:JSON.stringify({canonical:{permission:'employer-authorized',key:'fixture-key'}})});
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const jobs=Array.from({length:9},(_,index)=>{
    const id=501+index;
    return {...job,id:'greenhouse:canonical:'+id,company:'Candidate QA '+id,url:'https://job-boards.greenhouse.io/canonical/jobs/'+id,publish:firstDay.toISOString()};
  });
  const refreshDay=(offset,count)=>{
    t.mock.timers.setTime(firstDay.getTime()+offset*86400000);
    db.prepare('UPDATE feed_cache SET fetched_at=?').run(Date.now());
    db.prepare("UPDATE feed_cache SET payload=? WHERE feed='greenhouse:canonical'").run(JSON.stringify(jobs.slice(0,count)));
  };
  const sent=[], messages=new Map();
  const notify=(id,posting,subject,snippet,calendar='')=>{
    const employer=jobs[posting-501].company;
    messages.set(id,{threadId:'thread-'+posting,internalDate:String(Date.now()),snippet,
      payload:{headers:[{name:'From',value:'recruiting@example.test'},{name:'Subject',value:subject+' - '+job.title+' at '+employer}],
        parts:calendar?[{mimeType:'text/calendar',body:{data:Buffer.from(calendar).toString('base64url')}}]:[]}});
  };
  globalThis.fetch=async(target,options={})=>{
    const url=new URL(target);
    if(url.hostname==='oauth2.googleapis.com')return Response.json({refresh_token:'fixture-refresh',access_token:'fixture-access',
      scope:'https://www.googleapis.com/auth/gmail.readonly'});
    if(url.hostname==='gmail.googleapis.com') {
      if(url.pathname.endsWith('/labels'))return Response.json({labels:[{id:'Label_JobHunter',name:'JobHunter'}]});
      if(url.pathname.endsWith('/messages'))return Response.json({messages:[...messages.keys()].map(id=>({id}))});
      return Response.json(messages.get(url.pathname.split('/').at(-1)));
    }
    assert.equal(url.hostname,'boards-api.greenhouse.io');
    const id=Number(url.pathname.split('/').at(-1));
    if(options.method==='POST'){sent.push(id);return Response.json({success:true,receipt:'Application '+id});}
    const names=id===501?['first_name','last_name','email','resume_text','unsupported_question']:['first_name','last_name','email','resume_text'];
    return Response.json({questions:names.map(name=>({required:true,fields:[{name,type:name==='resume_text'?'textarea':'input_text'}]}))});
  };
  const workspace=async()=>await (await hit(env,'/api/workspace',{user:'a'})).json();
  const schedule=async()=>await (await hit(env,'/api/internal/automation',{method:'POST',extra:{Authorization:'Bearer '+env.JH_CRON_TOKEN}})).json();
  refreshDay(0,8);
  await hit(env,'/api/profile',{user:'a',method:'POST',data:{first:'Candidate',last:'QA',roles:job.title,daily:true,autoApply:true,dailyCap:5}});
  await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture});
  const {authorizationUrl}=await (await hit(env,'/api/gmail/connect',{user:'a',method:'POST',data:{}})).json();
  assert.equal((await hit(env,'/oauth/gmail?code=fixture&state='+new URL(authorizationUrl).searchParams.get('state'),{user:'a'})).status,303);
  assert.equal((await schedule()).processed,1);
  assert.deepEqual(sent,[502,503,504,505]);
  assert.ok((await workspace()).reviews.some(row=>row.job_id==='greenhouse:canonical:501'));

  refreshDay(1,8);
  notify('call',502,'Phone screen','Your recruiter call has been confirmed.',
    'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nDTSTART:20261116T113000Z\r\nEND:VEVENT\r\nEND:VCALENDAR');
  notify('interview',503,'Reschedule your interview','Confirmed slot 2026-11-15T14:00:00+05:00');
  notify('selection',504,'Selection notice','We have shortlisted you for the next stage.');
  assert.equal((await schedule()).processed,1);
  assert.deepEqual(sent,[502,503,504,505,506,507,508]);
  const active=await workspace();
  assert.equal(active.daily,true);
  assert.equal(active.hired,false);
  assert.equal(active.saved.find(row=>row.job_id.endsWith(':504')).status,'selection');
  assert.deepEqual(active.upcomingInterviews.map(row=>[row.category,row.interview_at]),[
    ['interview','2026-11-15T09:00:00.000Z'],['phone_screen','2026-11-16T11:30:00.000Z']
  ]);

  refreshDay(2,8);
  notify('cancellation',502,'Re: Phone screen','The event has changed.','BEGIN:VCALENDAR\r\nMETHOD:CANCEL\r\nEND:VCALENDAR');
  notify('rejection',503,'Re: Interview invitation','Unfortunately you have not been selected.');
  assert.equal((await schedule()).processed,1);
  const after=await workspace();
  assert.deepEqual(after.upcomingInterviews,[]);
  assert.equal(after.saved.find(row=>row.job_id.endsWith(':502')).status,'interview_cancelled');
  assert.equal(after.saved.find(row=>row.job_id.endsWith(':503')).status,'rejection');
  assert.equal(after.daily,true);
  const pdf=await (await hit(env,'/api/report.pdf',{user:'a'})).text();
  assert.match(pdf,/Interview canceled/);
  assert.match(pdf,/rejection/);

  refreshDay(3,9);
  assert.equal((await hit(env,'/api/automation/control',{user:'a',method:'POST',data:{hired:true}})).status,200);
  assert.equal((await schedule()).processed,0);
  assert.equal((await workspace()).hired,true);
  assert.equal((await workspace()).daily,false);
  assert.deepEqual(sent,[502,503,504,505,506,507,508]);
});

test('the scheduler saves and emails a daily PDF once, with a visible delivery stage', {timeout:8000}, async t=>{
  const {env,db}=await environment();
  Object.assign(env,{JH_GMAIL_CLIENT_ID:'fixture-digest-client',JH_GMAIL_CLIENT_SECRET:'fixture-digest-secret',JH_PUBLIC_ORIGIN:origin});
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const sendScope='https://www.googleapis.com/auth/gmail.send';
  const scopes='https://www.googleapis.com/auth/gmail.readonly '+sendScope;
  let signalStart, finishSend, sends=0;
  const started=new Promise(resolve=>{signalStart=resolve;});
  const release=new Promise(resolve=>{finishSend=resolve;});
  globalThis.fetch=async(target,options={})=>{
    const url=new URL(target);
    if(url.hostname==='oauth2.googleapis.com')return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',scope:scopes});
    assert.equal(url.hostname,'gmail.googleapis.com');
    if(url.pathname.endsWith('/profile'))return Response.json({emailAddress:'candidate@sender.test'});
    if(url.pathname.endsWith('/labels'))return Response.json({labels:[]});
    assert.ok(url.pathname.endsWith('/messages/send'));
    assert.equal(options.headers.Authorization,'Bearer fixture-access');
    const mime=Buffer.from(JSON.parse(options.body).raw,'base64url').toString('utf8');
    assert.match(mime,/^From: candidate@sender\.test\r\nTo: candidate@sender\.test/);
    const [attachment]=mime.matchAll(/filename="JobHunter-\d{4}-\d{2}-\d{2}\.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)\r\n--/g);
    const pdf=Buffer.from(attachment[1],'base64').toString();
    assert.match(pdf,/^%PDF/);
    assert.match(pdf,/Interview invitation/);
    sends++;
    signalStart();
    await release;
    return Response.json({id:'fixture-digest-receipt',threadId:'fixture-digest-thread'});
  };
  await hit(env,'/api/profile',{user:'a',method:'POST',data:{emailDigest:true,daily:true}});
  await hit(env,'/api/cv',{user:'a',method:'POST',contentType:'text/plain',data:fixture});
  db.prepare('INSERT INTO recruiter_messages VALUES(?,?,?,?,?,?,?,?,?)')
    .run('a','fixture-interview','fixture-thread','hiring@example.test','Interview invitation','interview',new Date().toISOString(),null,null);
  const {authorizationUrl}=await (await hit(env,'/api/gmail/connect',{user:'a',method:'POST',data:{send:true}})).json();
  const oauth=new URL(authorizationUrl);
  assert.match(oauth.searchParams.get('scope'),/gmail\.send/);
  assert.equal((await hit(env,'/oauth/gmail?code=fixture&state='+oauth.searchParams.get('state'),{user:'a'})).status,303);
  assert.equal((await hit(env,'/api/automation/run',{user:'a',method:'POST',data:{}})).status,200);
  assert.equal(sends,0);
  const schedule=async()=>await (await hit(env,'/api/internal/automation',{method:'POST',extra:{Authorization:'Bearer '+env.JH_CRON_TOKEN}})).json();
  const scheduled=schedule();
  try {
    await Promise.race([started,scheduled.then(()=>{throw new Error('Scheduled run ended before sending the PDF');})]);
    const active=await (await hit(env,'/api/workspace',{user:'a'})).json();
    assert.ok(active.schedulerLastContact);
    assert.equal(active.runs[0].status,'running');
    assert.equal(active.runs[0].summary.stage,'delivery');
    assert.equal(active.reports[0].email_status,'sending');
  } finally {finishSend();}
  assert.equal((await scheduled).processed,1);
  assert.equal((await schedule()).processed,0);
  const final=await (await hit(env,'/api/workspace',{user:'a'})).json();
  assert.equal(final.reports[0].email_status,'sent');
  assert.equal(final.runs[0].summary.digest,'sent');
  assert.equal(db.prepare('SELECT email_receipt FROM daily_reports WHERE owner=?').get('a').email_receipt,'fixture-digest-receipt');
  assert.equal(sends,1);
});
