const mailboxPattern=/^[a-z0-9_][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]{0,187}[a-z0-9])?\.[a-z]{2,24}$/i;
const mailboxes=/[a-z0-9_][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9.-]{0,187}[a-z0-9])?\.[a-z]{2,24}\b/gi;
const domain=value=>/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i.test(value||'');
const publicMailDomains=new Set(['gmail.com','googlemail.com','yahoo.com','yahoo.co.uk','hotmail.com','outlook.com','live.com','icloud.com','aol.com','proton.me','protonmail.com','gmx.com']);
export const validMailbox=value=>typeof value==='string'&&value.length<=254&&mailboxPattern.test(value)&&!value.includes('..');

export function emailApplicationRoutes(env) {
  try {
    return new Map(Object.entries(JSON.parse(env.JH_EMAIL_APPLICATION_ROUTES||'{}')).slice(0,40)
      .filter(([board,addresses])=>/^(?:greenhouse|ashby|lever|smartrecruiters):[a-z0-9_.-]{1,100}$/i.test(board)&&Array.isArray(addresses))
      .map(([board,addresses])=>[board.toLowerCase(),new Set(addresses.slice(0,6).filter(value=>typeof value==='string').map(value=>value.toLowerCase())
        .filter(value=>validMailbox(value)||(domain(value)&&!publicMailDomains.has(value))))])
      .filter(([,addresses])=>addresses.size));
  }catch{return new Map();}
}

export function emailDestination(job,routes) {
  const board=/^((?:greenhouse|ashby|lever|smartrecruiters):[a-z0-9_.-]{1,100}):/i.exec(job.id)?.[1]?.toLowerCase();
  const approved=routes.get(board);
  if(!approved)return null;
  const instruction=job.emailApplication===undefined?emailInstruction(job.description):job.emailApplication;
  if(!validMailbox(instruction?.recipient))return null;
  const recipient=instruction.recipient.toLowerCase();
  if(!approved.has(recipient)&&!approved.has(recipient.split('@')[1]))return null;
  return {provider:'email',recipient,subject:instruction.subject||'Application for '+job.title,extension:instruction.extension||null};
}

export function emailInstruction(value) {
  const text=String(value||'').slice(0,30000)
    .replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&amp;/gi,'&')
    .replace(/<!--[^]*?-->|<(?:script|style)\b[^>]*>[^]*?<\/(?:script|style)>/gi,' ')
    .replace(/<a\b[^>]*\bhref\s*=\s*["']mailto:([^"'?\s]+)[^"']*["'][^>]*>[\s\S]*?<\/a>/gi,' $1 ')
    .replace(/<\/?(?:br|li|p|div|h[1-6])\b[^>]*>/gi,'\n').replace(/<[^>]*>/g,' ')
    .replace(/&#(?:0*64|x0*40);|&commat;/gi,'@').replace(/&nbsp;|&#160;/gi,' ').replace(/&quot;|&#34;/gi,'"')
    .replace(/[\r\t]/g,' ').replace(/’/g,"'").replace(/[^\S\n]*\n[^\S\n]*/g,'\n');
  const entries=new Set();
  const cv=/\b(?:cv|r[eé]sum[eé]|curriculum vitae)\b/i;
  for(const match of text.matchAll(mailboxes)) {
    const address=match[0].toLowerCase();
    if(!validMailbox(address))continue;
    const before=text.slice(Math.max(0,match.index-190),match.index).split(/\n{2,}|[.!?]\s+/).at(-1).normalize('NFKD').replace(/\p{M}/gu,'');
    const after=text.slice(match.index+match[0].length,match.index+match[0].length+110).split(/\n{2,}|[.!?](?:\s|$)/)[0].normalize('NFKD').replace(/\p{M}/gu,'');
    const deliver=/\b(?:e-?mail|send|submit|forward)\b[^.!?]{0,130}\b(?:cv|resume|curriculum vitae)\b[^.!?]{0,65}\b(?:to|at)\b[\s:()<>]*$/i.test(before);
    const attach=/\b(?:e-?mail|send (?:it )?to)\s*[:(< ]*$/i.test(before)&&/^(?:\s|[:),>])*\b(?:with|including|attach(?:ing)?|along with)\b/i.test(after)&&cv.test(after);
    if(deliver||attach)entries.add(address);
  }
  if(entries.size!==1)return null;
  const [recipient]=entries;
  const otherAddresses=[...new Set((text.match(mailboxes)||[]).map(address=>address.toLowerCase()))].filter(address=>address!==recipient);
  if(otherAddresses.length||/\b(?:do not|don't|never)\s+(?:e-?mail|send|submit)|\b(?:no longer accepting applications|applications (?:are |have )?closed|posting has expired)|\b(?:cc|bcc)\s*:/i.test(text))return null;
  const subject=text.match(/\b(?:email\s+)?subject(?:\s+line)?\s*:\s*(?:["“]([^"”\n]{1,105})["”]|([^.!?\n]{1,105}))/i);
  if(!subject&&/\b(?:subject(?:\s+line)?|quote (?:the )?(?:ref|reference|job code|job id))\b/i.test(text))return null;
  const emailSubject=(subject?.[1]||subject?.[2]||'').trim();
  if(emailSubject&&(/[<>\[\]{}]|@/.test(emailSubject)||/\b(?:your|enter|insert|include|replace|please)\b/i.test(emailSubject)))return null;
  if(/\b(?:include|provide|attach|specify|state|submit)\b[^.!?\n]{0,65}\b(?:salary|passport|identity|national id|references|transcripts?|completed form|work samples?|portfolio)\b/i.test(text)||
    /\battach\b[^.!?\n]{0,65}\bcover letter\b/i.test(text))return null;
  const extension=text.match(/\b(?:cv|resume)\b[^.!?\n]{0,45}\b(?:in|as)\s+(?:a\s+)?(pdf|docx|txt)\b/i)?.[1]?.toLowerCase()||null;
  return {recipient,subject:emailSubject,extension};
}

const utf8=new TextEncoder();
function base64(bytes) {
  let binary='';
  for(let offset=0;offset<bytes.length;offset+=16384)binary+=String.fromCharCode(...bytes.subarray(offset,offset+16384));
  return btoa(binary);
}
const lines=bytes=>base64(bytes).match(/.{1,76}/g)?.join('\r\n')||'';

function mimeSubject(value) {
  const chunks=[];
  let current='';
  for(const symbol of value.replace(/[\x00-\x1f\x7f]+/g,' ').trim().slice(0,150)) {
    if(utf8.encode(current+symbol).length>42){chunks.push(current);current='';}
    current+=symbol;
  }
  if(current)chunks.push(current);
  return chunks.map(chunk=>'=?UTF-8?B?'+base64(utf8.encode(chunk))+'?=').join('\r\n ');
}

async function message(sender,to,subject,letter,attachment) {
  const boundary='jobhunter-'+crypto.randomUUID();
  const mime=[`From: ${sender}`,`To: ${to}`,`Subject: ${mimeSubject(subject)}`,`Date: ${new Date().toUTCString()}`,'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,'',`--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',lines(utf8.encode(letter)),
    `--${boundary}`,`Content-Type: ${attachment.blob.type}`,`Content-Disposition: attachment; filename="${attachment.name}"`,
    'Content-Transfer-Encoding: base64','',lines(new Uint8Array(await attachment.blob.arrayBuffer())),`--${boundary}--`,''].join('\r\n');
  return base64(utf8.encode(mime)).replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
}

export function applicationMessage(sender,to,subject,letter,attachment) {
  if(!validMailbox(sender)||!validMailbox(to)||sender.toLowerCase()===to.toLowerCase()||!letter||
    !/^resume\.(?:pdf|docx|txt)$/.test(attachment?.name)||!['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','text/plain'].includes(attachment.blob.type))return null;
  return message(sender,to,subject,letter,attachment);
}

export function reportMessage(sender,day,body,pdf) {
  if(!validMailbox(sender)||!/^\d{4}-\d{2}-\d{2}$/.test(day))return null;
  return message(sender,sender,'JobHunter AI daily report — '+day,body,{name:'JobHunter-'+day+'.pdf',blob:new Blob([pdf],{type:'application/pdf'})});
}
