import { unzipSync } from 'fflate';
import { extractText, getDocumentProxy } from 'unpdf';

const fileLimit = 3 * 1024 * 1024;
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const fromBase64 = value => Uint8Array.from(atob(value), c=>c.charCodeAt(0));
const toBase64 = value => {
  let text='';
  for(let offset=0;offset<value.length;offset+=16384)text+=String.fromCharCode(...value.subarray(offset,offset+16384));
  return btoa(text);
};
export const cvLimit=fileLimit;
export const attachmentLimit=650*1024;

export async function cvText(buffer, filename) {
  if (!buffer.byteLength || buffer.byteLength>fileLimit) throw new Error('Choose a CV under 3 MB.');
  const bytes = new Uint8Array(buffer);
  const suffix = filename.toLowerCase().split('.').at(-1);
  let text;
  if(suffix==='txt') text=decoder.decode(bytes);
  else if(suffix==='pdf') {
    const doc=await getDocumentProxy(bytes,{isEvalSupported:false,useSystemFonts:false,disableFontFace:true,verbosity:0});
    try {
      if(doc.numPages>12) throw new Error('Choose a CV with at most 12 pages.');
      text=(await extractText(doc,{mergePages:true})).text;
    } finally {await doc.destroy?.();}
  } else if(suffix==='docx') {
    const files=unzipSync(bytes,{filter:file=>file.name==='word/document.xml'&&file.originalSize<=1024*1024});
    const xml=files['word/document.xml'];
    if(!xml) throw new Error('The DOCX did not contain readable text.');
    text=decoder.decode(xml).replace(/<\/w:p>/gi,'\n').replace(/<[^>]*>/g,'').replace(/&(amp|lt|gt|quot|apos);/g,
      (_,entity)=>({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[entity]);
  } else throw new Error('Use a PDF, DOCX or TXT CV.');
  const result=String(text).replace(/[\w.!#$%&'*+\/=\-^`{|}~]+@[\w.-]+\.[a-z]{2,}/gi,' ')
    .replace(/\+?\d[\d .()-]{7,}\d/g,' ').replace(/\s+/g,' ').trim().slice(0,28000);
  if(!/[\p{L}]{3}/u.test(result)||result.length<40) throw new Error('Choose a text-readable CV or upload a TXT copy.');
  return result;
}

async function cvKey(secret) {
  if (!secret) throw new Error('CV storage is being configured. Try again shortly.');
  return crypto.subtle.importKey('raw',fromBase64(secret),'AES-GCM',false,['encrypt','decrypt']);
}

export async function encryptCv(text,owner,secret) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(owner)},await cvKey(secret),encoder.encode(text));
  return toBase64(iv)+':'+toBase64(new Uint8Array(ciphertext));
}

export async function decryptCv(value,owner,secret) {
  if(!value) return '';
  const [iv,ciphertext]=value.split(':').map(fromBase64);
  return decoder.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:encoder.encode(owner)},await cvKey(secret),ciphertext));
}

export async function sealAttachment(bytes,filename,owner,secret) {
  const suffix=filename.toLowerCase().split('.').at(-1);
  const types={txt:'text/plain',pdf:'application/pdf',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'};
  return encryptCv(JSON.stringify({name:'resume.'+suffix,type:types[suffix],encoded:toBase64(new Uint8Array(bytes))}),'attachment:'+owner,secret);
}

export async function openAttachment(value,owner,secret) {
  if(!value)return null;
  const data=JSON.parse(await decryptCv(value,'attachment:'+owner,secret));
  return {name:data.name,blob:new Blob([fromBase64(data.encoded)],{type:data.type})};
}
