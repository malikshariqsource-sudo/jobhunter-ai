import { decryptCv, encryptCv } from './cv.js';
import { googleFeedJob } from './platforms.js';

const limit=256000;
const ownerKey=owner=>'google-alert-feed:'+owner;

export function googleFeedUrl(value) {
  if(typeof value!=='string'||value.length>230)return null;
  try {
    const url=new URL(value.trim());
    if(url.protocol!=='https:'||!['www.google.com','google.com'].includes(url.hostname)||
      url.port||url.username||url.password||url.search||url.hash||
      !/^\/alerts\/feeds\/\d{5,25}\/\d{5,25}\/?$/.test(url.pathname))return null;
    return 'https://www.google.com'+url.pathname.replace(/\/$/,'');
  }catch{return null;}
}

const xmlEntities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
const unescapeXml=value=>String(value||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
  .replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[a-f0-9]{1,6});/gi,(entity,name)=>{
    if(name[0]!=='#')return xmlEntities[name.toLowerCase()]||entity;
    const hex=name[1].toLowerCase()==='x';
    const numeral=Number.parseInt(name.slice(hex?2:1),hex?16:10);
    return numeral>0&&numeral<=0x10ffff?String.fromCodePoint(numeral):'';
  });

async function readFeed(url) {
  const response=await fetch(url,{headers:{Accept:'application/atom+xml, application/xml, text/xml'},redirect:'manual',signal:AbortSignal.timeout(6500)});
  if(!response.ok||Number(response.headers.get('Content-Length'))>limit||!response.body)throw new Error('Google Alerts feed unavailable.');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let size=0,xml='';
  for(;;) {
    const chunk=await reader.read();
    if(chunk.done)break;
    size+=chunk.value.byteLength;
    if(size>limit){await reader.cancel();throw new Error('Google Alerts feed is too large.');}
    xml+=decoder.decode(chunk.value,{stream:true});
  }
  xml+=decoder.decode();
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||!/^\s*(?:<\?xml[^>]+\?>\s*)?<feed(?=\s|>)[^>]*xmlns=["']http:\/\/www\.w3\.org\/2005\/Atom["'][^>]*>/i.test(xml))
    throw new Error('The URL did not return a Google Alerts feed.');
  const jobs=new Map();
  const value=(entry,pattern)=>unescapeXml(entry.match(pattern)?.[1]).trim();
  const entries=xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi);
  const candidates=[];
  for(const [,entry] of entries) {
    if(candidates.length>=30)break;
    candidates.push(googleFeedJob({
      href:value(entry,/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i),
      title:value(entry,/<title\b[^>]*>([\s\S]*?)<\/title>/i),
      description:value(entry,/<(?:content|summary)\b[^>]*>([\s\S]*?)<\/(?:content|summary)>/i),
      received:value(entry,/<(?:published|updated)\b[^>]*>([\s\S]*?)<\/(?:published|updated)>/i)
    }));
  }
  for(const job of await Promise.all(candidates))if(job)jobs.set(job.id,job);
  return [...jobs.values()];
}

export async function saveGoogleFeed(env,owner,url) {
  const encrypted=await encryptCv(url,ownerKey(owner),env.JH_CV_KEY);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM private_jobs WHERE owner=? AND job_id LIKE 'google-feed:%'").bind(owner),
    env.DB.prepare(`INSERT INTO google_alert_feeds(owner,url_cipher) VALUES(?,?) ON CONFLICT(owner) DO UPDATE
      SET url_cipher=excluded.url_cipher,last_checked=NULL,state=NULL`).bind(owner,encrypted)
  ]);
}

export async function removeGoogleFeed(env,owner) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM google_alert_feeds WHERE owner=?').bind(owner),
    env.DB.prepare("DELETE FROM private_jobs WHERE owner=? AND job_id LIKE 'google-feed:%'").bind(owner)
  ]);
}

export async function syncGoogleFeed(env,owner) {
  const record=await env.DB.prepare('SELECT url_cipher,last_checked FROM google_alert_feeds WHERE owner=?').bind(owner).first();
  const now=Date.now();
  if(!record||now-(record.last_checked||0)<60000)return {count:0,unavailable:false};
  const claim=await env.DB.prepare('UPDATE google_alert_feeds SET last_checked=? WHERE owner=? AND url_cipher=? AND coalesce(last_checked,0)<=?')
    .bind(now,owner,record.url_cipher,now-60000).run();
  if(!claim.meta?.changes)return {count:0,unavailable:false};
  const status=value=>env.DB.prepare('UPDATE google_alert_feeds SET state=? WHERE owner=? AND url_cipher=? AND last_checked=?').bind(value,owner,record.url_cipher,now);
  try {
    const url=googleFeedUrl(await decryptCv(record.url_cipher,ownerKey(owner),env.JH_CV_KEY));
    if(!url)throw new Error('Invalid Google Alerts feed.');
    const jobs=await readFeed(url);
    const writes=jobs.map(job=>env.DB.prepare(`INSERT INTO private_jobs(owner,job_id,payload,expires_at)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM google_alert_feeds WHERE owner=? AND url_cipher=? AND last_checked=?)
      ON CONFLICT(owner,job_id) DO UPDATE SET payload=excluded.payload,expires_at=excluded.expires_at`)
      .bind(owner,job.id,JSON.stringify(job),Date.parse(job.discoveredAt)+15*86400000,owner,record.url_cipher,now));
    const result=await env.DB.batch([...writes,status('available')]);
    return {count:result.slice(0,-1).filter(write=>write.meta?.changes).length,unavailable:false};
  } catch {
    await status('unavailable').run();
    return {count:0,unavailable:true};
  }
}
